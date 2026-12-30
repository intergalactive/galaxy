package Galaxy.Runtime.Core

import Galaxy.Base.Configuration
import Galaxy.Base.IO
import Galaxy.Base.Processes
import Galaxy.Base.Redaction
import Galaxy.Base.Strings
import Galaxy.Runtime.Core.Events
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.IO
import System.Security.Cryptography
import System.Text
import System.Threading
import System.Threading.Tasks

internal enum ShellStatus { Running, Completed, Failed, Cancelled }
internal enum ShellShutdownKind { Stopped, Error, Completed, AutoCleanup }
internal enum ShellMode { Sync, Async }

internal data class ShellShutdown(ShellId string, ExecutionId int64, Reason ShellShutdownKind,
                                  ExitCode int32?, CommandSha256 string)

internal data class ShellExecutionState(Status ShellStatus, CompletedAt DateTimeOffset? = nil, Pid int32? = nil,
                                       ExitCode int32? = nil, Background bool = false, PromotedFromSync bool = false,
                                       NotificationOwed bool = false, NotificationDeferred bool = false,
                                       BlockingReads int32 = 0)

// Per-session inputs for baking shell environments and capturing output.
internal data class ShellSessionContext(SessionId string = "", Redaction RedactionFilter? = nil,
                                        StateDirectory string? = nil,
                                        Source Func[IReadOnlyList[KeyValuePair[string, string]]]? = nil,
                                        RipgrepDirectory string? = nil, Warn Action[string]? = nil, Windows bool? = nil,
                                        Publish Func[EventEmission, Task]? = nil, EnsureState Action? = nil)

internal sealed class ShellExecution(shellId string, id int64, command string, description string?, mode ShellMode,
                                     started DateTimeOffset, redaction RedactionFilter? = nil,
                                     sink Action[ShellOutputChunk]? = nil, publisher ShellOutputPublisher? = nil) {
    internal let ShellId string = shellId
    internal let Id int64 = id
    internal let Command string = command
    internal let Description string? = description
    internal let Mode ShellMode = mode
    internal let StartedAt DateTimeOffset = started
    internal let Lifetime CancellationTokenSource = CancellationTokenSource()
    internal let Ready TaskCompletionSource = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
    internal let Done TaskCompletionSource = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
    internal var State ShellExecutionState = ShellExecutionState(ShellStatus.Running, Background: mode == ShellMode.Async)
    internal var StopReason ShellShutdownKind? = nil
    internal var Cancellation Task?
    internal let Publisher ShellOutputPublisher? = publisher
    internal let Output ShellOutputCapture = ShellOutputCapture(shellId, id, redaction,
        if publisher == nil { sink } else { (chunk ShellOutputChunk) -> {
            sink?.Invoke(chunk)
            publisher.Post(chunk)
        } }, nil)
}

internal sealed class ShellRecord(cwd string, environment ImmutableArray[KeyValuePair[string, string]],
                                 flags ImmutableArray[string], created DateTimeOffset) {
    internal let Cwd string = cwd
    internal let Environment ImmutableArray[KeyValuePair[string, string]] = environment
    internal let Flags ImmutableArray[string] = flags
    internal let CreatedAt DateTimeOffset = created
    internal var CommandCount int64
    internal var Last ShellExecution?
    internal var LastLogStamp int64?
}

internal sealed class ShellManager(target Func[string, BoundExecutionTarget], resolver ShellResolver,
                                   knobs EnvironmentKnobRegistry, clock TimeProvider, kind ShellKind,
                                   context ShellSessionContext? = nil) {
    private let gate object = Object()
    private let session ShellSessionContext = context ?? ShellSessionContext()
    private let secrets Dictionary[string, IDisposable] = Dictionary[string, IDisposable](StringComparer.Ordinal)
    private let records Dictionary[string, ShellRecord] = Dictionary[string, ShellRecord](StringComparer.Ordinal)
    private let reasons Queue[ShellShutdown] = Queue[ShellShutdown](100)
    private var defaults ShellOptions = ShellOptions()
    private var nextExecution int64
    private var closing bool

    internal func Configure(options ShellOptions) {
        lock gate { defaults = defaults.Overlay(options) }
    }

    internal func RestoreEnded(id string, cwd string, environment IEnumerable[KeyValuePair[string, string]]) {
        lock gate {
            resolver.AllocatePast(id)
            let _ = records.TryAdd(id, NewRecord(cwd, environment, tool: true))
        }
    }

    // The environment entries overlay the baked shell-safe environment for a new shell.
    internal async func StartAsync(command string, cwd string, environment IEnumerable[KeyValuePair[string, string]],
                                  token CancellationToken, id string? = nil, tool bool = true,
                                  mode ShellMode = ShellMode.Sync, description string? = nil,
                                  output Action[ShellOutputChunk]? = nil, toolCallId string? = nil,
                                  agentId string? = nil) Task[ShellExecution] {
        token.ThrowIfCancellationRequested()
        if command.Contains('\0') { throw SessionCreate.Invalid("Invalid shell option: command.") }
        var execution ShellExecution
        var shell ShellRecord
        var logStamp int64? = nil
        lock gate {
            ObjectDisposedException.ThrowIf(closing, this)
            let shellId = id ?? resolver.AllocateId()
            if records.TryGetValue(shellId, out let existing) {
                if let current = existing.Last {
                    if current.State.Status == ShellStatus.Running || current.Done.Task.IsFaulted {
                        throw InvalidOperationException("This shell already has a running execution.")
                    }
                }
                shell = existing
            } else {
                shell = NewRecord(cwd, environment, tool)
                resolver.AllocatePast(shellId)
                records.Add(shellId, shell)
            }
            nextExecution = checked(nextExecution + 1)
            // Live `tool.shell_output` events need a tool call to attach to.
            let publisher = if !string.IsNullOrEmpty(toolCallId) && session.Publish != nil {
                ShellOutputPublisher(toolCallId, agentId, session.Publish, Warn)
            } else { nil }
            let started = clock.GetUtcNow()
            execution = ShellExecution(shellId, nextExecution, command, description, mode, started,
                session.Redaction, output, publisher)
            if defaults.LogShells == true {
                let stamp = started.ToUnixTimeMilliseconds()
                logStamp = if let last = shell.LastLogStamp { Math.Max(stamp, last + 1) } else { stamp }
                shell.LastLogStamp = logStamp
            }
            shell.Last = execution
            shell.CommandCount += 1
        }
        using let cancelLaunch = token.Register(() -> CancelLaunch(execution))
        let run = RunAsync(shell, execution, logStamp, token)
        try {
            await execution.Ready.Task.ConfigureAwait(false)
        } catch (Exception) {
            await run.ConfigureAwait(false)
            rethrow
        }
        return execution
    }

    internal async func StopAsync(id string, executionId int64) Task[bool] {
        let stopped = BeginStop(id, executionId, ShellShutdownKind.Stopped)
        if stopped == nil { return false }
        await stopped.ConfigureAwait(false)
        return true
    }

    internal async func CloseAsync() Task {
        let completion = List[Task]()
        lock gate {
            closing = true
            for entry in records.Values {
                if let execution = entry.Last {
                    if execution.State.Status == ShellStatus.Running {
                        CancelLocked(execution, ShellShutdownKind.AutoCleanup)
                    }
                    if execution.State.Status == ShellStatus.Running || execution.Done.Task.IsFaulted {
                        completion.Add(execution.Done.Task)
                    }
                }
            }
        }
        try { await Task.WhenAll(completion).ConfigureAwait(false) }
        finally { ReleaseSecrets() }
    }

    private func ReleaseSecrets() {
        lock gate {
            for lease in secrets.Values { lease.Dispose() }
            secrets.Clear()
        }
    }

    internal func Inspect(id string) (bool, ShellExecutionState?, ImmutableArray[string]) {
        lock gate {
            if !records.TryGetValue(id, out let shell) { return (false, nil, ImmutableArray[string].Empty) }
            if let current = shell.Last { return (true, current.State, current.Output.Recent) }
            return (true, nil, ImmutableArray[string].Empty)
        }
    }

    internal func SetNotification(id string, executionId int64, owed bool, deferred bool,
                                  blockingReads int32, promote bool = false) bool {
        ArgumentOutOfRangeException.ThrowIfNegative(blockingReads)
        lock gate {
            if let current = FindLocked(id, executionId) {
                current.State = current.State with { NotificationOwed = owed, NotificationDeferred = deferred,
                    BlockingReads = blockingReads, Background = current.State.Background || promote,
                    PromotedFromSync = current.State.PromotedFromSync || (promote && current.Mode == ShellMode.Sync) }
                return true
            }
            return false
        }
    }

    internal func Shutdowns() ImmutableArray[ShellShutdown] {
        lock gate { return ImmutableArray.CreateRange(reasons) }
    }

    private func FindLocked(id string, executionId int64) ShellExecution? ->
        if records.TryGetValue(id, out let shell) && shell.Last?.Id == executionId { shell.Last } else { nil }

    private func BeginStop(id string, executionId int64, reason ShellShutdownKind) Task? {
        lock gate {
            let execution = FindLocked(id, executionId)
            if execution == nil { return nil }
            if execution.State.Status == ShellStatus.Running { CancelLocked(execution, reason) }
            else if !execution.Done.Task.IsFaulted { return nil }
            return execution.Done.Task
        }
    }

    private func CancelLaunch(execution ShellExecution) {
        lock gate {
            if !execution.Ready.Task.IsCompleted {
                CancelLocked(execution, ShellShutdownKind.Stopped)
            }
        }
    }

    private func CancelLocked(execution ShellExecution, reason ShellShutdownKind) {
        if execution.StopReason == nil {
            execution.StopReason = reason
            execution.Cancellation = execution.Cancellation ?? execution.Lifetime.CancelAsync()
        }
    }

    // Bakes the shell-safe environment from the live process environment, then applies the overlay.
    private func NewRecord(cwd string, overlay IEnumerable[KeyValuePair[string, string]], tool bool) ShellRecord {
        let windows = session.Windows ?? OperatingSystem.IsWindows()
        let source = session.Source?.Invoke() ?? ShellEnvironment.ReadProcess()
        let secretNames = defaults.SecretNames ?? ImmutableArray[string].Empty
        let built = ShellEnvironment.Build(source, ShellEnvironmentRequest(session.SessionId, kind, windows,
            secretNames, defaults.NonInteractive == true,
            ShellEnvironment.ExistingRipgrepDirectory(session.RipgrepDirectory), knobs.ReadExact("USE_BUILTIN_RIPGREP")))
        for warning in built.Warnings { Warn(warning) }
        for value in built.Secrets { RegisterSecret(value) }
        let comparison = if windows { StringComparer.OrdinalIgnoreCase } else { StringComparer.Ordinal }
        let variables = List[KeyValuePair[string, string]](built.Variables)
        for item in overlay {
            if ShellEnvironment.IsSensitive(item.Key, secretNames) { RegisterSecret(item.Value) }
            if ShellEnvironment.IsBlocked(item.Key, secretNames) || comparison.Equals(item.Key, "GALAXY_AGENT_SESSION_ID") { continue }
            if kind == ShellKind.Bash && defaults.NonInteractive != true && comparison.Equals(item.Key, "BASH_ENV") { continue }
            let _ = variables.RemoveAll(entry -> comparison.Equals(entry.Key, item.Key))
            variables.Add(item)
        }
        return ShellRecord(cwd, variables.ToImmutableArray(), defaults.Flags(kind, tool), clock.GetUtcNow())
    }

    private func RegisterSecret(value string) {
        if let filter = session.Redaction {
            if value.Trim().Length != 0 && !secrets.ContainsKey(value) { secrets.Add(value, filter.Register(value)) }
        }
    }

    private func Warn(message string) {
        try { session.Warn?.Invoke(message) } catch (Exception) { }
    }

    private func PublishLaunch(execution ShellExecution, pid int32?, caller CancellationToken) bool {
        lock gate {
            if caller.IsCancellationRequested { CancelLocked(execution, ShellShutdownKind.Stopped) }
            if execution.StopReason != nil { return false }
            execution.State = execution.State with { Pid = pid }
            execution.Ready.SetResult()
            return true
        }
    }

    private async func RunAsync(shell ShellRecord, execution ShellExecution, logStamp int64?, caller CancellationToken) Task {
        let token = execution.Lifetime.Token
        var process IExecutionProcess? = nil
        var readers Task? = nil
        var code int32? = nil
        var error Exception? = nil
        var cleanupFailure Exception? = nil
        using let readerStop = CancellationTokenSource.CreateLinkedTokenSource(token)
        try {
            if let stamp = logStamp { OpenLog(execution, stamp) }
            let launch = target(shell.Cwd)
            let argv = await BuildArgvAsync(launch, shell, execution.Command, token).ConfigureAwait(false)
            let launched = await launch.SpawnAsync(ExecutionSpawn.ForShell(argv, shell.Cwd, shell.Environment), token).ConfigureAwait(false)
            process = launched
            if !PublishLaunch(execution, launched.ProcessId, caller) { throw OperationCanceledException(token) }
            let stdout = launched.StandardOutput
            let stderr = launched.StandardError
            let capture = execution.Output
            let outputRead = ReadAsync(stdout, capture, ShellStream.Stdout, readerStop.Token)
            let errorRead = ReadAsync(stderr, capture, ShellStream.Stderr, readerStop.Token)
            readers = Task.WhenAll(outputRead, errorRead)
            code = await launched.WaitForExitAsync(token).ConfigureAwait(false)
            let drain = DrainAsync(readers, outputRead, errorRead, capture, readerStop, token)
            try { await launched.KillTreeAsync().ConfigureAwait(false) }
            catch (Exception) {
                ShellProcessTasks.ObserveFault(drain)
                rethrow
            }
            await drain.ConfigureAwait(false)
        } catch (ex ContainmentCleanupUnconfirmedException) {
            error = ex
            cleanupFailure = ex
        } catch (ex Exception) { error = ex }
        if error != nil && readers != nil {
            lock gate { execution.Cancellation = execution.Cancellation ?? execution.Lifetime.CancelAsync() }
            // Aborted readers can outlive even a successful disposal; observe their late faults.
            ShellProcessTasks.ObserveFault(readers)
        }
        if process != nil {
            try { await process.DisposeAsync().ConfigureAwait(false) }
            catch (ex Exception) { cleanupFailure = cleanupFailure ?? ex }
        }
        execution.Output.Close(truncated: error != nil && readers != nil)
        // Every chunk is published before the execution reports completion.
        if let publisher = execution.Publisher { await publisher.CompleteAsync().ConfigureAwait(false) }
        await FinishAsync(execution, code, error, cleanupFailure, caller).ConfigureAwait(false)
    }

    private async func BuildArgvAsync(launch BoundExecutionTarget, shell ShellRecord, command string,
                                      token CancellationToken) Task[ImmutableArray[string]] {
        if kind == ShellKind.Bash {
            return ShellCommand.Argv(kind, resolver.Bash(knobs), shell.Flags, command)
        }
        // Verify on the launch target before any user command runs (S08-180 on failure).
        let environment = ShellResolver.ProbeEnvironment(knobs)
        let install = await resolver.PowerShellAsync(launch, ShellResolver.FindPowerShell(environment),
            AppContext.BaseDirectory, environment, clock, token).ConfigureAwait(false)
        return ShellCommand.Argv(kind, install.Path, shell.Flags, command)
    }

    private async func FinishAsync(execution ShellExecution, code int32?, error Exception?,
                                   cleanupFailure Exception?, caller CancellationToken) Task {
        var cancellation Task?
        lock gate {
            if !execution.Ready.Task.IsCompleted && caller.IsCancellationRequested {
                CancelLocked(execution, ShellShutdownKind.Stopped)
            }
            cancellation = execution.Cancellation
            // Failed cleanup can also leave a cancellation callback blocked on the provider.
            if cancellation == nil || cleanupFailure != nil {
                FinishLocked(execution, code, error, cleanupFailure, caller)
                return
            }
        }
        var failure = error
        try { await cancellation!!.ConfigureAwait(false) }
        catch (ex Exception) { failure = failure ?? ex }
        lock gate { FinishLocked(execution, code, failure, cleanupFailure, caller) }
    }

    private func FinishLocked(execution ShellExecution, code int32?, error Exception?,
                              cleanupFailure Exception?, caller CancellationToken) {
        let reason = if cleanupFailure != nil { ShellShutdownKind.Error } else {
            execution.StopReason ??
                (if error != nil || code != 0 { ShellShutdownKind.Error } else { ShellShutdownKind.Completed })
        }
        let status = switch reason {
            case ShellShutdownKind.Stopped or ShellShutdownKind.AutoCleanup: ShellStatus.Cancelled
            case ShellShutdownKind.Completed: ShellStatus.Completed
            default: ShellStatus.Failed
        }
        execution.State = execution.State with { Status = status, CompletedAt = clock.GetUtcNow(), ExitCode = code }
        if reasons.Count == 100 { let _ = reasons.Dequeue() }
        let hash = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(execution.Command))).ToLowerInvariant()
        reasons.Enqueue(ShellShutdown(execution.ShellId, execution.Id, reason, code, hash))
        if !execution.Ready.Task.IsCompleted {
            if execution.StopReason != nil {
                execution.Ready.SetCanceled(if caller.IsCancellationRequested { caller } else { execution.Lifetime.Token })
            } else {
                execution.Ready.SetException(cleanupFailure ?? error ?? InvalidOperationException())
            }
        }
        if cleanupFailure != nil && execution.Cancellation != nil {
            let cancellation = execution.Cancellation!!
            cancellation.ConfigureAwait(false).GetAwaiter().UnsafeOnCompleted(() -> {
                let _ = cancellation.Exception
                execution.Lifetime.Dispose()
            })
        } else { execution.Lifetime.Dispose() }
        if cleanupFailure == nil { execution.Done.SetResult() }
        else {
            execution.Done.SetException(cleanupFailure)
            // A background execution may fail before anyone joins it.
            let _ = execution.Done.Task.Exception
        }
    }

    // After exit: a 500 ms inactivity grace that new output resets, bounded by a 10 s ceiling.
    private async func DrainAsync(readers Task, outputRead Task, errorRead Task, capture ShellOutputCapture,
                                  stop CancellationTokenSource, token CancellationToken) Task {
        if !readers.IsCompleted {
            using let deadline = ShellDrainDeadline(clock)
            capture.Activity = deadline.Read
            try {
                let first = await Task.WhenAny(readers, deadline.Expired).WaitAsync(token).ConfigureAwait(false)
                if first != readers && !readers.IsCompleted {
                    // Cutoff is not a command failure. A reader or cleanup failure is still handled separately.
                    ShellProcessTasks.ObserveFault(stop.CancelAsync())
                    ShellProcessTasks.ObserveFault(readers)
                    capture.Close(truncated: true)
                    Warn(ShellDiagnosticStrings.DrainCutoff)
                    if outputRead.IsFaulted { await outputRead.ConfigureAwait(false) }
                    if errorRead.IsFaulted { await errorRead.ConfigureAwait(false) }
                    return
                }
            } finally { capture.Activity = nil }
        }
        await readers.ConfigureAwait(false)
    }

    private func OpenLog(execution ShellExecution, stamp int64) {
        guard let root = session.StateDirectory else { return }
        try {
            session.EnsureState?.Invoke()
            let directory = Path.Combine(root, "shell-logs")
            ProcessLogFiles.EnsureDirectory(directory, privateOnly: true)
            using let pinned = ProcessLogDirectory(directory, privateOnly: true)
            let name = "shell-${LogName(execution.ShellId)}-$stamp.log"
            let handle = pinned.Open(name, FileMode.CreateNew)
            try { execution.Output.AttachLog(StreamWriter(FileStream(handle, FileAccess.Write), UTF8Encoding(false))) }
            catch (Exception) {
                handle.Dispose()
                rethrow
            }
        } catch (IOException) { Warn(ShellDiagnosticStrings.LogUnavailable) }
          catch (UnauthorizedAccessException) { Warn(ShellDiagnosticStrings.LogUnavailable) }
    }

    private async func ReadAsync(stream Stream, capture ShellOutputCapture, which ShellStream,
                                 token CancellationToken) Task {
        let buffer = [4096]uint8
        for {
            let count = await stream.ReadAsync(buffer.AsMemory(), token).ConfigureAwait(false)
            token.ThrowIfCancellationRequested()
            if count == 0 { break }
            capture.Write(which, buffer, count)
        }
        capture.Complete(which)
    }

    shared {
        internal prop DrainGrace TimeSpan -> TimeSpan.FromMilliseconds(500)
        internal prop DrainCeiling TimeSpan -> TimeSpan.FromSeconds(10)

        // Shell ids come from callers; keep the log name inside shell-logs.
        private func LogName(id string) string {
            let name = StringBuilder(id.Length)
            for ch in id {
                let _ = name.Append(if char.IsAsciiLetterOrDigit(ch) || ch == '-' || ch == '_' { ch } else { '_' })
            }
            return name.ToString()
        }
    }
}

internal sealed class ShellDrainDeadline : IDisposable {
    private let gate object = Object()
    private let clock TimeProvider
    private let ceiling ITimer
    private let grace ITimer
    private let expired TaskCompletionSource = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
    private var lastRead int64
    private var disposed bool
    internal prop Expired Task -> expired.Task

    internal init(clock TimeProvider) {
        this.clock = clock
        lastRead = clock.GetTimestamp()
        ceiling = clock.CreateTimer(_ -> { let _ = expired.TrySetResult() }, nil,
            ShellManager.DrainCeiling, Timeout.InfiniteTimeSpan)
        grace = clock.CreateTimer(_ -> CheckGrace(), nil, ShellManager.DrainGrace, Timeout.InfiniteTimeSpan)
    }

    private func CheckGrace() {
        lock gate {
            if disposed { return }
            let remaining = ShellManager.DrainGrace - clock.GetElapsedTime(lastRead)
            if remaining <= TimeSpan.Zero { let _ = expired.TrySetResult() }
            else { let _ = grace.Change(remaining, Timeout.InfiniteTimeSpan) }
        }
    }

    internal func Read() {
        lock gate {
            if disposed { return }
            lastRead = clock.GetTimestamp()
            let _ = grace.Change(ShellManager.DrainGrace, Timeout.InfiniteTimeSpan)
        }
    }

    public func Dispose() {
        lock gate { disposed = true }
        grace.Dispose()
        ceiling.Dispose()
    }
}

internal shared class ShellProcessTasks {
    internal func ObserveFault(task Task) {
        task.ConfigureAwait(false).GetAwaiter().UnsafeOnCompleted(() -> { let _ = task.Exception })
    }
}
