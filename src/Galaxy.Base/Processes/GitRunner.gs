package Galaxy.Base.Processes

import Galaxy.Base.Configuration
import System
import System.Collections.Concurrent
import System.Collections.Generic
import System.Globalization
import System.IO
import System.Text
import System.Threading
import System.Threading.Tasks

internal enum GitOperandKind { Ref, Path }

internal data class GitOperand(Kind GitOperandKind, Value string)

internal enum GitFailureKind { Argument, Launch, Execution, Cleanup, Exit, Timeout, OutputLimit, Probe }

internal sealed class GitFailure(kind GitFailureKind, message string, cause Exception? = nil,
                                 result GitResult? = nil) : Exception(message, cause) {
    internal prop Kind GitFailureKind -> kind
    internal prop Result GitResult? -> result
}

internal data class GitResult(ExitCode int32?, Stdout string, Stderr string, TimedOut bool,
                             StdoutTruncated bool, StderrTruncated bool) {
    internal func EnsureSuccess() {
        if TimedOut { throw GitFailure(GitFailureKind.Timeout, "Git timed out.", result: this) }
        if ExitCode != 0 { throw GitFailure(GitFailureKind.Exit, "Git exited unsuccessfully.", result: this) }
        if StdoutTruncated || StderrTruncated {
            throw GitFailure(GitFailureKind.OutputLimit, "Git output exceeded the capture limit.", result: this)
        }
    }
}

internal data class GitVersion(Number Version, Display string)
internal data class GitRepositoryFacts(Version GitVersion, IsBare bool, Root string, MainRoot string)

// The target owns executable and hook-directory paths and confirms process-tree cleanup on disposal.
internal interface IGitProcess : IAsyncDisposable {
    prop StandardInput Stream { get; }
    prop StandardOutput Stream { get; }
    prop StandardError Stream { get; }
    func WaitForExitAsync(token CancellationToken) Task[int32];
}

internal sealed class GitRunner(executable string, emptyHooksDirectory string, knobs EnvironmentKnobRegistry,
                                spawn Func[IEnumerable[string], string, IEnumerable[KeyValuePair[string, string]],
                                           CancellationToken, Task[IGitProcess]],
                                clock TimeProvider) {
    private let facts ConcurrentDictionary[string, GitRepositoryFacts] =
        ConcurrentDictionary[string, GitRepositoryFacts](StringComparer.Ordinal)
    private let configuredBareFacts ConcurrentDictionary[string, GitRepositoryFacts] =
        ConcurrentDictionary[string, GitRepositoryFacts](StringComparer.Ordinal)
    private var version GitVersion?

    // Commands and fixed arguments are owned by the runtime. Variable refs and paths go through operands.
    internal func RunAsync(cwd string, command string, token CancellationToken, fixedArgs IEnumerable[string]? = nil,
                           operands IEnumerable[GitOperand]? = nil,
                           environment IEnumerable[KeyValuePair[string, string]]? = nil,
                           timeout TimeSpan? = nil) Task[GitResult] {
        if string.IsNullOrEmpty(command) || command[0] == '-' || command.Contains('\0') {
            throw GitFailure(GitFailureKind.Argument, "Invalid Git command.")
        }
        let args = List[string]{command}
        if fixedArgs != nil {
            for arg in fixedArgs {
                if arg == nil || arg == "--" || arg.Contains('\0') {
                    throw GitFailure(GitFailureKind.Argument, "Invalid fixed Git argument.")
                }
                args.Add(arg)
            }
        }
        if command == "commit" {
            args.Add("--no-verify")
            args.Add("--no-gpg-sign")
        }
        if operands != nil {
            var separated = false
            for operand in operands {
                let value = operand.Value
                if string.IsNullOrEmpty(value) || value[0] == '-' || value.Contains('\0') {
                    throw GitFailure(GitFailureKind.Argument, "Git refs and paths cannot be empty, start with '-' or contain NUL.")
                }
                if !separated && operand.Kind == GitOperandKind.Path {
                    args.Add("--")
                    separated = true
                }
                args.Add(value)
            }
        }
        return InvokeAsync(cwd, args, environment, timeout ?? MaximumTimeout, token)
    }

    internal async func ProbeVersionAsync(cwd string, token CancellationToken) Task[GitVersion] {
        token.ThrowIfCancellationRequested()
        if let prior = Volatile.Read(in version) { return prior }
        let result = await InvokeAsync(cwd, []string{"--version"}, nil, MaximumTimeout, token).ConfigureAwait(false)
        result.EnsureSuccess()
        let parsed = ParseVersion(result.Stdout)
        return Interlocked.CompareExchange(ref version, parsed, nil) ?? parsed
    }

    // Worktree discovery accepts a subdirectory but never opts in to opening a bare repository.
    internal async func ProbeRepositoryAsync(cwd string, token CancellationToken) Task[GitRepositoryFacts] {
        token.ThrowIfCancellationRequested()
        if facts.TryGetValue(cwd, out let prior) { return prior }
        let git = await ProbeVersionAsync(cwd, token).ConfigureAwait(false)
        let bare = await RunAsync(cwd, "rev-parse", token, []string{"--is-bare-repository"}).ConfigureAwait(false)
        bare.EnsureSuccess()
        if OutputLine(bare.Stdout) != "false" {
            throw GitFailure(GitFailureKind.Probe, "Worktree discovery requires a non-bare repository.")
        }
        if git.Number < Version(2, 36) {
            throw GitFailure(GitFailureKind.Probe, "Probing the main worktree requires Git 2.36 or later.")
        }
        let top = await RunAsync(cwd, "rev-parse", token, []string{"--show-toplevel"}).ConfigureAwait(false)
        top.EnsureSuccess()
        let root = OutputLine(top.Stdout)
        if facts.TryGetValue(root, out let known) { return facts.GetOrAdd(cwd, known) }
        let worktrees = await RunAsync(root, "worktree", token, []string{"list", "--porcelain", "-z"}).ConfigureAwait(false)
        worktrees.EnsureSuccess()
        let stop = worktrees.Stdout.IndexOf('\0')
        if stop <= 9 || !worktrees.Stdout.StartsWith("worktree ", StringComparison.Ordinal) {
            throw GitFailure(GitFailureKind.Probe, "Unexpected Git worktree response.")
        }
        return Remember(cwd, git, false, root, worktrees.Stdout.Substring(9, stop - 9))
    }

    // Only call for a bare root explicitly configured by the caller, never as a discovery fallback.
    internal async func ProbeConfiguredBareRepositoryAsync(root string, token CancellationToken) Task[GitRepositoryFacts] {
        token.ThrowIfCancellationRequested()
        if configuredBareFacts.TryGetValue(root, out let prior) { return prior }
        let git = await ProbeVersionAsync(root, token).ConfigureAwait(false)
        let result = await InvokeAsync(root, []string{"--git-dir=.", "rev-parse", "--is-bare-repository",
            "--absolute-git-dir"}, nil, MaximumTimeout, token).ConfigureAwait(false)
        result.EnsureSuccess()
        let output = OutputLine(result.Stdout)
        if !output.StartsWith("true\n", StringComparison.Ordinal) {
            throw GitFailure(GitFailureKind.Probe, "The configured Git directory is not a bare repository.")
        }
        let actual = output.Substring(5)
        return Remember(root, git, true, actual, actual)
    }

    private func Remember(cwd string, git GitVersion, bare bool, root string, main string) GitRepositoryFacts {
        if root.Length == 0 || main.Length == 0 || root.Contains('\uFFFD') || main.Contains('\uFFFD') {
            throw GitFailure(GitFailureKind.Probe, "Git returned an invalid repository path.")
        }
        let cache = if bare { configuredBareFacts } else { facts }
        return cache.GetOrAdd(cwd, cache.GetOrAdd(root, GitRepositoryFacts(git, bare, root, main)))
    }

    private func InvokeAsync(cwd string, args IEnumerable[string],
                             additions IEnumerable[KeyValuePair[string, string]]?, timeout TimeSpan,
                             caller CancellationToken) Task[GitResult] {
        if string.IsNullOrEmpty(cwd) || cwd.Contains('\0') || timeout <= TimeSpan.Zero || timeout > MaximumTimeout {
            throw GitFailure(GitFailureKind.Argument, "Invalid Git working directory or timeout.")
        }
        caller.ThrowIfCancellationRequested()
        let git = Volatile.Read(in version)
        let argv = List[string]{executable, "--no-pager", "-c", "core.hooksPath=$emptyHooksDirectory"}
        if git == nil || git.Number < Version(2, 31) {
            // Older Git does not understand GIT_CONFIG_COUNT.
            argv.AddRange([]string{"-c", "safe.bareRepository=explicit", "-c", "credential.interactive=never",
                "-c", "core.fsmonitor="})
        }
        argv.AddRange(args)
        let environment = BuildEnvironment(knobs, additions, git)
        return RunBoundedAsync(cwd, argv, environment, timeout, caller)
    }

    private async func RunBoundedAsync(cwd string, argv List[string], environment Dictionary[string, string],
                                       timeout TimeSpan, caller CancellationToken) Task[GitResult] {
        using let timer = CancellationTokenSource(timeout, clock)
        using let lifetime = CancellationTokenSource.CreateLinkedTokenSource(caller, timer.Token)
        return await ExecuteAsync(cwd, argv, environment, lifetime.Token, timer.Token, caller).ConfigureAwait(false)
    }

    private async func ExecuteAsync(cwd string, argv List[string], environment Dictionary[string, string],
                                    token CancellationToken, deadline CancellationToken, caller CancellationToken) Task[GitResult] {
        var process IGitProcess
        try {
            process = await spawn.Invoke(argv, cwd, environment, token).ConfigureAwait(false)
        } catch (ex ContainmentCleanupUnconfirmedException) {
            throw GitFailure(GitFailureKind.Cleanup, "Could not confirm Git process-tree cleanup.", ex)
        } catch (ex Exception) {
            caller.ThrowIfCancellationRequested()
            if ex is OperationCanceledException && deadline.IsCancellationRequested {
                return GitResult(nil, "", "", true, false, false)
            }
            throw GitFailure(GitFailureKind.Launch, "Could not launch Git.", ex)
        }
        let stdout = GitCapture()
        let stderr = GitCapture()
        var exit int32? = nil
        var failure Exception? = nil
        try {
            exit = await CollectAsync(process, stdout, stderr, token).ConfigureAwait(false)
        } catch (ex Exception) { failure = ex }
        await ConfirmCleanupAsync(process, failure).ConfigureAwait(false)
        caller.ThrowIfCancellationRequested()
        let timedOut = failure is OperationCanceledException && deadline.IsCancellationRequested
        if failure != nil && !timedOut {
            throw GitFailure(GitFailureKind.Execution, "Git process observation failed.", failure)
        }
        let (outputText, outputCut) = stdout.Snapshot()
        let (errorText, errorCut) = stderr.Snapshot()
        return GitResult(exit, outputText, errorText, timedOut, outputCut, errorCut)
    }

    shared {
        internal prop MaximumTimeout TimeSpan -> TimeSpan.FromSeconds(120)
        internal const CaptureLimit int32 = 1024 * 1024

        private async func CollectAsync(process IGitProcess, stdout GitCapture, stderr GitCapture,
                                        token CancellationToken) Task[int32] {
            process.StandardInput.Dispose()
            let output = process.StandardOutput
            let error = process.StandardError
            let exit = process.WaitForExitAsync(token)
            let completion = Task.WhenAll(stdout.ReadAsync(output, token), stderr.ReadAsync(error, token), exit)
            try {
                await completion.WaitAsync(token).ConfigureAwait(false)
                return await exit.ConfigureAwait(false)
            } catch (Exception) {
                completion.ConfigureAwait(false).GetAwaiter().UnsafeOnCompleted(() -> { let _ = completion.Exception })
                rethrow
            }
        }

        private async func ConfirmCleanupAsync(process IGitProcess, failure Exception?) Task {
            try { await process.DisposeAsync().ConfigureAwait(false) }
            catch (ex Exception) {
                throw GitFailure(GitFailureKind.Cleanup, "Could not confirm Git process-tree cleanup.",
                    if failure == nil { ex } else { AggregateException(failure, ex) })
            }
        }

        private func OutputLine(text string) string ->
            if text.EndsWith('\n') { text.Substring(0, text.Length - 1) } else { text }

        private func ParseVersion(text string) GitVersion {
            let display = text.TrimEnd('\r', '\n')
            let prefix = "git version "
            if display.StartsWith(prefix, StringComparison.Ordinal) {
                var end = prefix.Length
                while end < display.Length && (char.IsAsciiDigit(display[end]) || display[end] == '.') { end++ }
                if display[end - 1] == '.' { end-- }
                if Version.TryParse(display.AsSpan(prefix.Length, end - prefix.Length), out let number) &&
                   number.Build >= 0 {
                    return GitVersion(number, display)
                }
            }
            throw GitFailure(GitFailureKind.Probe, "Unexpected Git version response.")
        }

        private func BuildEnvironment(knobs EnvironmentKnobRegistry, additions IEnumerable[KeyValuePair[string, string]]?,
                                      git GitVersion?) Dictionary[string, string] {
            let env = Dictionary[string, string](StringComparer.OrdinalIgnoreCase)
            for name in []string{"PATH", "HOME", "USERPROFILE", "SystemRoot"} {
                if let value = knobs.ReadExact(name) { env.Add(name, value) }
            }
            if additions != nil {
                for entry in additions {
                    if string.IsNullOrEmpty(entry.Key) || entry.Key.Contains('=') || entry.Key.Contains('\0') ||
                       entry.Value == nil || entry.Value.Contains('\0') ||
                       string.Equals(entry.Key, "GIT_CONFIG_PARAMETERS", StringComparison.OrdinalIgnoreCase) {
                        throw GitFailure(GitFailureKind.Argument, "Invalid explicit Git environment entry.")
                    }
                    // Set with the latest spelling, including for Git's case-sensitive names on Unix.
                    let _ = env.Remove(entry.Key)
                    env.Add(entry.Key, entry.Value)
                }
            }
            var count = 0
            if env.TryGetValue("GIT_CONFIG_COUNT", out let countText) &&
               (!int32.TryParse(countText, NumberStyles.None, CultureInfo.InvariantCulture, out count) || count > 1000000) {
                count = 0
            }
            Set(env, "GIT_CONFIG_KEY_$count", "safe.bareRepository")
            Set(env, "GIT_CONFIG_VALUE_$count", "explicit")
            Set(env, "GIT_CONFIG_KEY_${count + 1}", "credential.interactive")
            Set(env, "GIT_CONFIG_VALUE_${count + 1}", "never")
            Set(env, "GIT_CONFIG_KEY_${count + 2}", "core.fsmonitor")
            // Empty also means false on current Git and is safe before the version is known.
            Set(env, "GIT_CONFIG_VALUE_${count + 2}", if git != nil && git.Number >= Version(2, 36) { "false" } else { "" })
            Set(env, "GIT_CONFIG_COUNT", (count + 3).ToString(CultureInfo.InvariantCulture))
            Set(env, "GIT_LITERAL_PATHSPECS", "1")
            Set(env, "GIT_OPTIONAL_LOCKS", "0")
            Set(env, "GIT_TERMINAL_PROMPT", "0")
            // Git treats ":" as a no-op editor without starting another process.
            Set(env, "GIT_EDITOR", ":")
            Set(env, "GIT_SEQUENCE_EDITOR", ":")
            Set(env, "GCM_INTERACTIVE", "Never")
            Set(env, "GIT_ASKPASS", "")
            Set(env, "SSH_ASKPASS", "")
            return env
        }

        private func Set(environment Dictionary[string, string], name string, value string) {
            let _ = environment.Remove(name)
            environment.Add(name, value)
        }
    }
}

internal sealed class GitCapture {
    private let gate object = Object()
    private let retained MemoryStream = MemoryStream()
    private var truncated bool

    internal async func ReadAsync(stream Stream, token CancellationToken) Task {
        let buffer = [8192]uint8
        for {
            let read = await stream.ReadAsync(buffer.AsMemory(), token).ConfigureAwait(false)
            if read == 0 { return }
            token.ThrowIfCancellationRequested()
            lock gate {
                let keep = Math.Min(read, GitRunner.CaptureLimit - int32(retained.Length))
                retained.Write(buffer, 0, keep)
                truncated = truncated || keep < read
            }
        }
    }

    internal func Snapshot() (string, bool) {
        lock gate { return (Encoding.UTF8.GetString(retained.GetBuffer(), 0, int32(retained.Length)), truncated) }
    }
}
