package Galaxy.Runtime.Core

import Galaxy.Base.Configuration
import Galaxy.Base.Processes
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

internal sealed class ShellExecution(shellId string, id int64, command string, description string?, mode ShellMode,
                                     started DateTimeOffset) {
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
    internal let Output Queue[string] = Queue[string](10)
}

internal sealed class ShellRecord(cwd string, environment ImmutableArray[KeyValuePair[string, string]],
                                 flags ImmutableArray[string], created DateTimeOffset) {
    internal let Cwd string = cwd
    internal let Environment ImmutableArray[KeyValuePair[string, string]] = environment
    internal let Flags ImmutableArray[string] = flags
    internal let CreatedAt DateTimeOffset = created
    internal var CommandCount int64
    internal var Last ShellExecution?
}

internal sealed class ShellManager(target Func[string, BoundExecutionTarget], resolver ShellResolver,
                                   knobs EnvironmentKnobRegistry, clock TimeProvider, kind ShellKind) {
    private let gate object = Object()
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

    internal async func StartAsync(command string, cwd string, environment IEnumerable[KeyValuePair[string, string]],
                                  token CancellationToken, id string? = nil, tool bool = true,
                                  mode ShellMode = ShellMode.Sync, description string? = nil) Task[ShellExecution] {
        token.ThrowIfCancellationRequested()
        if command.Contains('\0') { throw SessionCreate.Invalid("Invalid shell option: command.") }
        var execution ShellExecution
        var shell ShellRecord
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
            execution = ShellExecution(shellId, nextExecution, command, description, mode, clock.GetUtcNow())
            shell.Last = execution
            shell.CommandCount += 1
        }
        using let cancelLaunch = token.Register(() -> CancelLaunch(execution))
        let run = RunAsync(shell, execution, token)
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

    internal func CloseAsync() Task {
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
        return Task.WhenAll(completion)
    }

    internal func Inspect(id string) (bool, ShellExecutionState?, ImmutableArray[string]) {
        lock gate {
            if !records.TryGetValue(id, out let shell) { return (false, nil, ImmutableArray[string].Empty) }
            if let current = shell.Last { return (true, current.State, ImmutableArray.CreateRange(current.Output)) }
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

    private func NewRecord(cwd string, environment IEnumerable[KeyValuePair[string, string]], tool bool) ShellRecord {
        let variables = ImmutableArray.CreateBuilder[KeyValuePair[string, string]]()
        for item in environment {
            if kind == ShellKind.Bash && defaults.NonInteractive != true && item.Key == "BASH_ENV" { continue }
            variables.Add(item)
        }
        return ShellRecord(cwd, variables.ToImmutable(), defaults.Flags(kind, tool), clock.GetUtcNow())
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

    private async func RunAsync(shell ShellRecord, execution ShellExecution, caller CancellationToken) Task {
        let token = execution.Lifetime.Token
        var process IExecutionProcess? = nil
        var readers Task? = nil
        var code int32? = nil
        var error Exception? = nil
        var cleanupFailure Exception? = nil
        try {
            let launch = target(shell.Cwd)
            let argv = await BuildArgvAsync(launch, shell, execution.Command, token).ConfigureAwait(false)
            let launched = await launch.SpawnAsync(ExecutionSpawn.ForShell(argv, shell.Cwd, shell.Environment), token).ConfigureAwait(false)
            process = launched
            if !PublishLaunch(execution, launched.ProcessId, caller) { throw OperationCanceledException(token) }
            let stdout = launched.StandardOutput
            let stderr = launched.StandardError
            readers = Task.WhenAll(ReadAsync(stdout, execution, token), ReadAsync(stderr, execution, token))
            code = await launched.WaitForExitAsync(token).ConfigureAwait(false)
            await launched.KillTreeAsync().ConfigureAwait(false)
            await readers.WaitAsync(TimeSpan.FromSeconds(5), clock, token).ConfigureAwait(false)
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

    private async func ReadAsync(stream Stream, execution ShellExecution, token CancellationToken) Task {
        using let reader = StreamReader(stream, leaveOpen: true)
        let chars = [1024]char
        let line = StringBuilder()
        for {
            let count = await reader.ReadAsync(chars.AsMemory(), token).ConfigureAwait(false)
            token.ThrowIfCancellationRequested()
            if count == 0 { break }
            for i in 0 ... count {
                if chars[i] == '\n' {
                    KeepLine(execution, line)
                    let _ = line.Clear()
                } else if line.Length < 4096 { let _ = line.Append(chars[i]) }
            }
        }
        if line.Length > 0 { KeepLine(execution, line) }
    }

    private func KeepLine(execution ShellExecution, line StringBuilder) {
        lock gate {
            if execution.State.Status != ShellStatus.Running { return }
            if execution.Output.Count == 10 { let _ = execution.Output.Dequeue() }
            execution.Output.Enqueue(line.ToString().TrimEnd('\r'))
        }
    }
}

internal shared class ShellProcessTasks {
    internal func ObserveFault(task Task) {
        task.ConfigureAwait(false).GetAwaiter().UnsafeOnCompleted(() -> { let _ = task.Exception })
    }
}
