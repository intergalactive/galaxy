package Galaxy.Runtime.Core

import Galaxy.Base.Configuration
import Galaxy.Base.IO
import Galaxy.Base.Patterns
import Galaxy.Base.Processes
import Galaxy.Base.Redaction
import Galaxy.Base.Strings
import Galaxy.Contracts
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
internal enum ShellShutdownKind { Stopped, Error, Completed, AutoCleanup, Aborted }
internal enum ShellMode { Sync, Async }
internal enum ShellWaitOutcome { Finished, Background, Retry }

internal data class ShellRunResult(Outcome ShellWaitOutcome, Execution ShellExecution? = nil,
                                   RetryMessage string? = nil, Poll bool = false, WaitExpired bool = false)
internal data class ShellReadResult(State ShellExecutionState, Output string, Matched bool,
                                    Elapsed TimeSpan = default(TimeSpan), Cwd string? = nil, Ended bool = false,
                                    Reason ShellShutdownKind? = nil, Truncated bool = false)
internal data class ShellListEntry(ShellId string, ExecutionId int64?, State ShellExecutionState?, Unread bool,
                                  CreatedAt DateTimeOffset, Description string?, Command string? = nil,
                                  Mode ShellMode = ShellMode.Sync, CommandCount int64 = 0, Reason ShellShutdownKind? = nil)
internal data class ShellCompletion(ShellId string, ExecutionId int64, State ShellExecutionState)
internal data class ShellPlacementStamp(Cwd string?, Workspace IResolvedSessionWorkspace?)

internal sealed class ShellReconfiguredException()
    : Exception(InterfaceStrings.Format(StringKeys.S08_164))

internal sealed class ShellBusyException() : InvalidOperationException("This shell already has a running execution.")

internal data class ShellShutdown(ShellId string, ExecutionId int64, Reason ShellShutdownKind,
                                  ExitCode int32?, CommandSha256 string)

internal data class ShellExecutionState(Status ShellStatus, CompletedAt DateTimeOffset? = nil, Pid int32? = nil,
                                       ExitCode int32? = nil, Background bool = false, PromotedFromSync bool = false,
                                       NotificationOwed bool = false, NotificationDeferred bool = false,
                                       BlockingReads int32 = 0, CleanupError string? = nil, CommandError string? = nil)

// Per-session inputs for baking shell environments and capturing output.
internal data class ShellSessionContext(SessionId string = "", Redaction RedactionFilter? = nil,
                                        StateDirectory string? = nil,
                                        Source Func[IReadOnlyList[KeyValuePair[string, string]]]? = nil,
                                        RipgrepDirectory string? = nil, Warn Action[string]? = nil, Windows bool? = nil,
                                        Publish Func[EventEmission, Task]? = nil, EnsureState Action? = nil,
                                        HasSystemNotifications Func[bool]? = nil, Notify Action[ShellCompletion]? = nil,
                                        Placement Func[ShellPlacementStamp]? = nil)

internal sealed class ShellExecution(shellId string, id int64, command string, description string?, mode ShellMode,
                                     redaction RedactionFilter? = nil,
                                     sink Action[ShellOutputChunk]? = nil, publisher ShellOutputPublisher? = nil,
                                     generation int64 = 0, placement ShellPlacementStamp? = nil, cwd string = "") {
    internal let ShellId string = shellId
    internal let Id int64 = id
    internal let Command string = command
    internal let Description string? = description
    internal let Mode ShellMode = mode
    internal let Generation int64 = generation
    internal let Placement ShellPlacementStamp? = placement
    internal let Cwd string = cwd
    internal let Lifetime CancellationTokenSource = CancellationTokenSource()
    internal let Ready TaskCompletionSource = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
    internal let Done TaskCompletionSource = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
    internal let Backgrounded TaskCompletionSource = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
    internal var State ShellExecutionState = ShellExecutionState(ShellStatus.Running, Background: mode == ShellMode.Async)
    internal var StopReason ShellShutdownKind? = nil
    internal var EndReason ShellShutdownKind? = nil
    internal var ResultRead bool
    internal var Cancellation Task?
    internal var Cleanup IExecutionProcess?
    internal var Retrying Task?
    internal var CleanupConfirmed bool
    internal var Announced bool
    internal var NotificationDelivered bool
    internal var Reconfigured bool
    internal let Publisher ShellOutputPublisher? = publisher
    internal let Output ShellOutputCapture = ShellOutputCapture(shellId, id, redaction,
        if publisher == nil { sink } else { (chunk ShellOutputChunk) -> {
            sink?.Invoke(chunk)
            publisher.Post(chunk)
        } }, nil)
}

internal sealed class ShellRecord(cwd string, environment ImmutableArray[KeyValuePair[string, string]],
                                 flags ImmutableArray[string], created DateTimeOffset, placement ShellPlacementStamp?) {
    internal let Cwd string = cwd
    internal let Environment ImmutableArray[KeyValuePair[string, string]] = environment
    internal let Flags ImmutableArray[string] = flags
    internal let CreatedAt DateTimeOffset = created
    internal let Placement ShellPlacementStamp? = placement
    internal var CommandCount int64
    internal var Last ShellExecution?
    internal var LastLogStamp int64?
}

internal sealed class ShellManager(target Func[string, BoundExecutionTarget], resolver ShellResolver,
                                   knobs EnvironmentKnobRegistry, clock TimeProvider, kind ShellKind,
                                   context ShellSessionContext? = nil) {
    private let gate object = Object()
    private let session ShellSessionContext = context ?? ShellSessionContext()
    private let lifecycle ShellLifecyclePublisher = ShellLifecyclePublisher(context?.Publish, context?.Notify, context?.Warn)
    private let secrets Dictionary[string, IDisposable] = Dictionary[string, IDisposable](StringComparer.Ordinal)
    private let records Dictionary[string, ShellRecord] = Dictionary[string, ShellRecord](StringComparer.Ordinal)
    private let reasons Queue[ShellShutdown] = Queue[ShellShutdown](100)
    private var defaults ShellOptions = ShellOptions()
    private var nextExecution int64
    private var generation int64
    private var closing bool
    private var systemNotifications bool

    internal func SetSystemNotifications(enabled bool) -> Volatile.Write(ref systemNotifications, enabled)
    internal prop HasNotifications bool -> NotificationsEnabled()
    internal func HasNotificationsAfterResume(enabled bool) bool -> NotificationsEnabled(enabled)

    internal func Configure(options ShellOptions) {
        lock gate {
            let updated = defaults.Overlay(options)
            if updated != defaults {
                defaults = updated
                generation = checked(generation + 1)
            }
        }
    }

    internal async func RunCommandAsync(command string, cwd string, environment IEnumerable[KeyValuePair[string, string]],
                                        initialWait TimeSpan, token CancellationToken, id string? = nil,
                                        mode ShellMode = ShellMode.Sync, description string? = nil,
                                        output Action[ShellOutputChunk]? = nil, toolCallId string? = nil,
                                        agentId string? = nil, shapeErrors bool = false) Task[ShellRunResult] {
        ArgumentOutOfRangeException.ThrowIfLessThan(initialWait, TimeSpan.Zero)
        var execution ShellExecution
        try {
            execution = await StartAsync(command, cwd, environment, token, id, mode: mode,
                description: description, output: output, toolCallId: toolCallId, agentId: agentId,
                shapeErrors: shapeErrors).ConfigureAwait(false)
        } catch (error ShellReconfiguredException) {
            return ShellRunResult(ShellWaitOutcome.Retry, RetryMessage: error.Message)
        }
        if shapeErrors && !execution.Ready.Task.IsCompletedSuccessfully {
            AcknowledgeRun(execution)
            return ShellRunResult(ShellWaitOutcome.Finished, execution)
        }
        if mode == ShellMode.Async { return ShellRunResult(ShellWaitOutcome.Background, execution, Poll: !NotificationsEnabled()) }
        var expired = false
        try {
            let _ = await Task.WhenAny(execution.Done.Task, execution.Backgrounded.Task)
                .WaitAsync(initialWait, clock, token).ConfigureAwait(false)
        } catch (TimeoutException) {
            lock gate {
                if !execution.State.Background { expired = Promote(execution.ShellId, execution.Id) }
            }
        } catch (OperationCanceledException) when token.IsCancellationRequested {
            var stopped Task? = nil
            lock gate {
                if !execution.State.Background && execution.State.Status == ShellStatus.Running {
                    CancelLocked(execution, ShellShutdownKind.Aborted)
                    stopped = execution.Done.Task
                }
            }
            if stopped != nil { await stopped.ConfigureAwait(false) }
            rethrow
        }
        var background bool
        lock gate { background = execution.State.Background }
        if background {
            return ShellRunResult(ShellWaitOutcome.Background, execution, Poll: !NotificationsEnabled(), WaitExpired: expired)
        }
        try { await execution.Done.Task.ConfigureAwait(false) }
        catch (Exception) when shapeErrors && execution.State.CleanupError != nil { }
        if shapeErrors { AcknowledgeRun(execution) }
        return ShellRunResult(ShellWaitOutcome.Finished, execution)
    }

    private func AcknowledgeRun(execution ShellExecution) {
        lock gate {
            let _ = execution.Output.Acknowledge()
            execution.ResultRead = true
        }
    }

    internal func Promote(id string, executionId int64) bool {
        lock gate {
            guard let execution = FindLocked(id, executionId) else { return false }
            if execution.State.Status != ShellStatus.Running || execution.StopReason != nil ||
               !execution.Ready.Task.IsCompletedSuccessfully { return false }
            if !execution.State.Background {
                execution.State = execution.State with { Background = true, PromotedFromSync = execution.Mode == ShellMode.Sync }
                execution.Backgrounded.SetResult()
                AnnounceLocked(execution)
            }
            return true
        }
    }

    internal func List(backgroundOnly bool = false) ImmutableArray[ShellListEntry] {
        lock gate {
            let entries = ImmutableArray.CreateBuilder[ShellListEntry]()
            let names = System.Collections.Generic.List[string](records.Keys)
            names.Sort(StringComparer.Ordinal)
            for name in names {
                let execution = records[name].Last
                if backgroundOnly && (execution == nil || !execution.Announced) { continue }
                let record = records[name]
                entries.Add(ShellListEntry(name, execution?.Id, execution?.State, execution?.Output.HasUnread == true,
                    record.CreatedAt, execution?.Description,
                    if let command = execution?.Command { session.Redaction?.Redact(command) ?? command } else { nil },
                    execution?.Mode ?? ShellMode.Sync, record.CommandCount, execution?.EndReason))
            }
            return entries.ToImmutable()
        }
    }

    internal func CompletionNotifications() ImmutableArray[ShellCompletion] {
        lock gate {
            let result = ImmutableArray.CreateBuilder[ShellCompletion]()
            for record in records.Values {
                if let execution = record.Last {
                    if execution.State.NotificationOwed && !execution.State.NotificationDeferred {
                        result.Add(ShellCompletion(execution.ShellId, execution.Id, execution.State))
                    }
                }
            }
            return result.ToImmutable()
        }
    }

    internal async func ReadAsync(id string, delay TimeSpan, until string?, token CancellationToken,
                                  tool bool = false) Task[ShellReadResult?] {
        ArgumentOutOfRangeException.ThrowIfLessThan(delay, TimeSpan.Zero)
        var pattern EcmaRegex? = nil
        if until != nil {
            if until.Length > 200 { throw InvalidUntil(ShellDiagnosticStrings.UntilTooLong) }
            if !EcmaRegex.TryCompile(until, "", true, out pattern, out _, out let message) { throw InvalidUntil(message) }
        }
        token.ThrowIfCancellationRequested()
        let started = clock.GetTimestamp()
        var execution ShellExecution
        let blocking = delay > TimeSpan.Zero
        lock gate {
            if !records.TryGetValue(id, out let record) { return nil }
            guard let current = record.Last else {
                return ShellReadResult(ShellExecutionState(ShellStatus.Completed), "", false, Ended: tool,
                    Reason: ShellShutdownKind.Completed)
            }
            execution = current
            if tool && execution.State.Status != ShellStatus.Running &&
               (execution.ResultRead || IsCancelled(execution.EndReason)) {
                return ShellReadResult(execution.State, "", false, Ended: true, Reason: execution.EndReason)
            }
            if blocking {
                execution.State = execution.State with { BlockingReads = execution.State.BlockingReads + 1,
                    NotificationDeferred = true }
            }

        }
        var matched = false
        var acknowledged = false
        try {
            using let timeout = CancellationTokenSource(if blocking { delay } else { Timeout.InfiniteTimeSpan }, clock)
            using let wait = CancellationTokenSource.CreateLinkedTokenSource(timeout.Token, token)
            try {
                if let matcher = pattern { matched = await MatchAsync(execution, matcher, blocking, wait.Token).ConfigureAwait(false) }
                else if blocking {
                    let changed = if tool { execution.Output.UnreadOrChanged() } else { execution.Done.Task }
                    let _ = await Task.WhenAny(execution.Done.Task, changed).WaitAsync(wait.Token).ConfigureAwait(false)
                }
            } catch (OperationCanceledException) when timeout.IsCancellationRequested && !token.IsCancellationRequested { }
            token.ThrowIfCancellationRequested()
            lock gate {
                let text = execution.Output.Acknowledge()
                let remaining = execution.State.BlockingReads - (if blocking { 1 } else { 0 })
                execution.State = execution.State with { NotificationOwed = false, BlockingReads = remaining,
                    NotificationDeferred = remaining > 0 }
                if execution.State.Status != ShellStatus.Running { execution.ResultRead = true }
                acknowledged = true
                return ShellReadResult(execution.State, text, matched && execution.State.Status == ShellStatus.Running,
                    clock.GetElapsedTime(started), execution.Cwd,
                    Ended: tool && IsCancelled(execution.EndReason),
                    Reason: execution.EndReason, Truncated: execution.Output.Truncated)
            }
        } finally {
            if blocking && !acknowledged {
                lock gate {
                    let remaining = execution.State.BlockingReads - 1
                    execution.State = execution.State with { BlockingReads = remaining, NotificationDeferred = remaining > 0 }
                    if remaining == 0 { NotifyLocked(execution) }
                }
            }
        }
    }

    private func IsCancelled(reason ShellShutdownKind?) bool {
        guard let value = reason else { return false }
        return value == ShellShutdownKind.Stopped || value == ShellShutdownKind.AutoCleanup || value == ShellShutdownKind.Aborted
    }

    private func InvalidUntil(detail string) StructuredRequestException ->
        SessionCreate.Invalid(InterfaceStrings.Format(StringKeys.S08_112, []StringSlot{StringSlot("error", detail)}))

    private async func MatchAsync(execution ShellExecution, pattern EcmaRegex, blocking bool,
                                  token CancellationToken) Task[bool] {
        var cursor int64 = 0
        for {
            token.ThrowIfCancellationRequested()
            let (next, line, changed) = execution.Output.NextLine(cursor)
            cursor = next
            if line != nil {
                let result = await pattern.MatchAsync(line, TimeSpan.FromMilliseconds(100), token, clock).ConfigureAwait(false)
                if result == EcmaMatchOutcome.Match { return true }
            } else {
                if !blocking || execution.Done.Task.IsCompleted { return false }
                let _ = await Task.WhenAny(changed, execution.Done.Task).WaitAsync(token).ConfigureAwait(false)
            }
        }
    }

    internal func RestoreEnded(id string, cwd string, environment IEnumerable[KeyValuePair[string, string]]) {
        lock gate {
            resolver.AllocatePast(id)
            let _ = records.TryAdd(id, NewRecord(cwd, environment, tool: true, placement: session.Placement?.Invoke()))
        }
    }

    // The environment entries overlay the baked shell-safe environment for a new shell.
    internal async func StartAsync(command string, cwd string, environment IEnumerable[KeyValuePair[string, string]],
                                  token CancellationToken, id string? = nil, tool bool = true,
                                  mode ShellMode = ShellMode.Sync, description string? = nil,
                                  output Action[ShellOutputChunk]? = nil, toolCallId string? = nil,
                                  agentId string? = nil, shapeErrors bool = false) Task[ShellExecution] {
        token.ThrowIfCancellationRequested()
        if command.Contains('\0') { throw SessionCreate.Invalid("Invalid shell option: command.") }
        if !ShellKillGuard.Allows(command, kind) { throw SessionCreate.Invalid(ShellDiagnosticStrings.UnsafeKill) }
        var execution ShellExecution
        var shell ShellRecord
        var logStamp int64? = nil
        lock gate {
            ObjectDisposedException.ThrowIf(closing, this)
            let shellId = id ?? resolver.AllocateId()
            let placement = session.Placement?.Invoke()
            if records.TryGetValue(shellId, out let existing) {
                if let current = existing.Last {
                    if current.State.Status == ShellStatus.Running || (current.Done.Task.IsFaulted && !current.CleanupConfirmed) {
                        if shapeErrors { throw ShellBusyException() }
                        throw InvalidOperationException("This shell already has a running execution.")
                    }
                }
                if existing.Last?.Reconfigured == true || !SamePlacement(existing.Placement, placement) {
                    shell = NewRecord(cwd, environment, tool, placement)
                    shell.LastLogStamp = existing.LastLogStamp
                    shell.CommandCount = existing.CommandCount
                    records[shellId] = shell
                } else { shell = existing }
            } else {
                shell = NewRecord(cwd, environment, tool, placement)
                resolver.AllocatePast(shellId)
                records.Add(shellId, shell)
            }
            nextExecution = checked(nextExecution + 1)
            // Live `tool.shell_output` events need a tool call to attach to.
            let publisher = if !string.IsNullOrEmpty(toolCallId) && session.Publish != nil {
                ShellOutputPublisher(toolCallId, agentId, session.Publish, Warn)
            } else { nil }
            execution = ShellExecution(shellId, nextExecution, command, description, mode,
                session.Redaction, output, publisher, generation, placement, shell.Cwd)
            if defaults.LogShells == true {
                let stamp = clock.GetUtcNow().ToUnixTimeMilliseconds()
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
            if !shapeErrors || token.IsCancellationRequested || !execution.Ready.Task.IsFaulted || execution.Reconfigured { rethrow }
        }
        return execution
    }

    internal async func StopAsync(id string, executionId int64? = nil) Task[bool] {
        let stopped = BeginStop(id, executionId, ShellShutdownKind.Stopped)
        if stopped == nil { return false }
        await stopped.ConfigureAwait(false)
        return true
    }

    internal async func CloseAsync() Task {
        let completion = System.Collections.Generic.List[Task]()
        lock gate {
            closing = true
            for entry in records.Values {
                if let execution = entry.Last {
                    if execution.State.Status == ShellStatus.Running {
                        CancelLocked(execution, ShellShutdownKind.AutoCleanup)
                    }
                    if execution.Cleanup != nil && execution.Done.Task.IsFaulted {
                        completion.Add(RetryLocked(execution, ShellShutdownKind.AutoCleanup))
                    } else if execution.State.Status == ShellStatus.Running || (execution.Done.Task.IsFaulted && !execution.CleanupConfirmed) {
                        completion.Add(execution.Done.Task)
                    }
                }
            }
        }
        try { await Task.WhenAll(completion).ConfigureAwait(false) }
        finally {
            ReleaseSecrets()
            await lifecycle.CloseAsync().ConfigureAwait(false)
        }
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

    internal func Shutdowns() ImmutableArray[ShellShutdown] {
        lock gate { return ImmutableArray.CreateRange(reasons) }
    }

    private func FindLocked(id string, executionId int64) ShellExecution? ->
        if records.TryGetValue(id, out let shell) && shell.Last?.Id == executionId { shell.Last } else { nil }

    private func BeginStop(id string, executionId int64?, reason ShellShutdownKind) Task? {
        lock gate {
            let execution = if let expected = executionId { FindLocked(id, expected) }
                            else if records.TryGetValue(id, out let record) { record.Last } else { nil }
            if execution == nil { return nil }
            if execution.Cleanup != nil && execution.Done.Task.IsFaulted { return RetryLocked(execution, reason) }
            if execution.State.Status == ShellStatus.Running { CancelLocked(execution, reason) }
            else if !execution.Done.Task.IsFaulted || execution.CleanupConfirmed { return nil }
            return execution.Done.Task
        }

    }

    private func RetryLocked(execution ShellExecution, reason ShellShutdownKind) Task {
        if let retry = execution.Retrying {
            if !retry.IsCompleted { return retry }
        }
        let process = execution.Cleanup!!
        let released = process.DisposeAsync()
        let retry = ConfirmRetryAsync(execution, released, reason)
        execution.Retrying = retry
        return retry
    }

    private async func ConfirmRetryAsync(execution ShellExecution, released ValueTask, reason ShellShutdownKind) Task {
        await released.ConfigureAwait(false)
        lock gate {
            execution.Cleanup = nil
            execution.CleanupConfirmed = true
            execution.State = execution.State with { Status = ShellStatus.Cancelled, CompletedAt = clock.GetUtcNow(),
                CleanupError = nil }
            RecordShutdownLocked(execution, reason, execution.State.ExitCode)
            if execution.Announced {
                execution.Announced = false
                lifecycle.Changed()
            }
        }
    }

    private func CancelLaunch(execution ShellExecution) {
        lock gate {
            if !execution.Ready.Task.IsCompleted {
                CancelLocked(execution, ShellShutdownKind.Aborted)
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
    private func NewRecord(cwd string, overlay IEnumerable[KeyValuePair[string, string]], tool bool,
                           placement ShellPlacementStamp? = nil) ShellRecord {
        let windows = session.Windows ?? OperatingSystem.IsWindows()
        let source = session.Source?.Invoke() ?? ShellEnvironment.ReadProcess()
        let secretNames = defaults.SecretNames ?? ImmutableArray[string].Empty
        let built = ShellEnvironment.Build(source, ShellEnvironmentRequest(session.SessionId, kind, windows,
            secretNames, defaults.NonInteractive == true,
            ShellEnvironment.ExistingRipgrepDirectory(session.RipgrepDirectory), knobs.ReadExact("USE_BUILTIN_RIPGREP")))
        for warning in built.Warnings { Warn(warning) }
        for value in built.Secrets { RegisterSecret(value) }
        let comparison = if windows { StringComparer.OrdinalIgnoreCase } else { StringComparer.Ordinal }
        let variables = System.Collections.Generic.List[KeyValuePair[string, string]](built.Variables)
        for item in overlay {
            if ShellEnvironment.IsSensitive(item.Key, secretNames) { RegisterSecret(item.Value) }
            if ShellEnvironment.IsBlocked(item.Key, secretNames) || comparison.Equals(item.Key, "GALAXY_AGENT_SESSION_ID") { continue }
            if kind == ShellKind.Bash && defaults.NonInteractive != true && comparison.Equals(item.Key, "BASH_ENV") { continue }
            let _ = variables.RemoveAll(entry -> comparison.Equals(entry.Key, item.Key))
            variables.Add(item)
        }
        return ShellRecord(cwd, variables.ToImmutableArray(), defaults.Flags(kind, tool), clock.GetUtcNow(), placement)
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
            if caller.IsCancellationRequested { CancelLocked(execution, ShellShutdownKind.Aborted) }
            if execution.StopReason != nil { return false }
            CheckContextLocked(execution)
            execution.State = execution.State with { Pid = pid }
            execution.Ready.SetResult()
            if execution.State.Background { AnnounceLocked(execution) }
            return true
        }
    }

    private func CheckContextLocked(execution ShellExecution) {
        if execution.Generation != generation || !SamePlacement(execution.Placement, session.Placement?.Invoke()) {
            throw ShellReconfiguredException()
        }
    }

    private func SamePlacement(before ShellPlacementStamp?, after ShellPlacementStamp?) bool ->
        string.Equals(before?.Cwd, after?.Cwd, StringComparison.Ordinal) &&
        object.ReferenceEquals(before?.Workspace, after?.Workspace)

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
            lock gate { CheckContextLocked(execution) }
            let launched = await launch.SpawnAsync(ExecutionSpawn.ForShell(argv, shell.Cwd, shell.Environment, clock), token).ConfigureAwait(false)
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
        } catch (ex ExecutionDrainUnconfirmedException) {
            error = ex
            cleanupFailure = ex
        } catch (ex Exception) { error = ex }
        if error != nil && readers != nil {
            lock gate { execution.Cancellation = execution.Cancellation ?? execution.Lifetime.CancelAsync() }
            // Aborted readers can outlive even a successful disposal; observe their late faults.
            ShellProcessTasks.ObserveFault(readers)
        }
        if process != nil && cleanupFailure is not ExecutionDrainUnconfirmedException {
            try { await process.DisposeAsync().ConfigureAwait(false) }
            catch (ex Exception) { cleanupFailure = cleanupFailure ?? ex }
        }
        if cleanupFailure is ExecutionDrainUnconfirmedException {
            lock gate { execution.Cleanup = process }
        }
        execution.Output.Close(truncated: error != nil && readers != nil)
        // Every chunk is published before the execution reports completion.
        if let publisher = execution.Publisher { await publisher.CompleteAsync().ConfigureAwait(false) }
        await FinishAsync(execution, code, error, cleanupFailure, caller, NotificationsEnabled()).ConfigureAwait(false)
    }

    private func NotificationsEnabled(configured bool? = nil) bool {
        if configured ?? Volatile.Read(in systemNotifications) { return true }
        try { return session.HasSystemNotifications?.Invoke() == true }
        catch (Exception) { return false }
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
                                   cleanupFailure Exception?, caller CancellationToken, notifications bool) Task {
        var cancellation Task?
        lock gate {
            if !execution.Ready.Task.IsCompleted && caller.IsCancellationRequested {
                CancelLocked(execution, ShellShutdownKind.Aborted)
            }
            cancellation = execution.Cancellation
            // Failed cleanup can also leave a cancellation callback blocked on the provider.
            if cancellation == nil || cleanupFailure != nil {
                FinishLocked(execution, code, error, cleanupFailure, caller, notifications)
                return
            }
        }
        var failure = error
        try { await cancellation!!.ConfigureAwait(false) }
        catch (ex Exception) { failure = failure ?? ex }
        lock gate { FinishLocked(execution, code, failure, cleanupFailure, caller, notifications) }
    }

    private func FinishLocked(execution ShellExecution, code int32?, error Exception?,
                              cleanupFailure Exception?, caller CancellationToken, notifications bool) {
        let reason = if cleanupFailure != nil { ShellShutdownKind.Error } else {
            execution.StopReason ??
                (if error != nil || code != 0 { ShellShutdownKind.Error } else { ShellShutdownKind.Completed })
        }
        let status = switch reason {
            case ShellShutdownKind.Stopped or ShellShutdownKind.AutoCleanup or ShellShutdownKind.Aborted: ShellStatus.Cancelled
            case ShellShutdownKind.Completed: ShellStatus.Completed
            default: ShellStatus.Failed
        }
        let owed = execution.Announced && notifications && status != ShellStatus.Cancelled && cleanupFailure == nil
        execution.State = execution.State with { Status = status, CompletedAt = clock.GetUtcNow(), ExitCode = code,
            NotificationOwed = owed, NotificationDeferred = owed && execution.State.BlockingReads > 0,
            CleanupError = cleanupFailure?.Message, CommandError = if let failure = error {
                session.Redaction?.Redact(failure.Message) ?? failure.Message
            } else { nil } }
        if execution.Announced && cleanupFailure == nil {
            execution.Announced = false
            lifecycle.Changed()
        }
        NotifyLocked(execution)
        RecordShutdownLocked(execution, reason, code)
        execution.Reconfigured = error is ShellReconfiguredException && cleanupFailure == nil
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

    private func RecordShutdownLocked(execution ShellExecution, reason ShellShutdownKind, code int32?) {
        execution.EndReason = reason
        if reasons.Count == 100 { let _ = reasons.Dequeue() }
        let hash = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(execution.Command))).ToLowerInvariant()
        reasons.Enqueue(ShellShutdown(execution.ShellId, execution.Id, reason, code, hash))
    }

    private func AnnounceLocked(execution ShellExecution) {
        if !execution.Announced {
            execution.Announced = true
            lifecycle.Changed()
        }
    }

    private func NotifyLocked(execution ShellExecution) {
        if execution.State.NotificationOwed && !execution.State.NotificationDeferred {
            lifecycle.Notify(() -> {
                lock gate {
                    if execution.State.NotificationOwed && !execution.State.NotificationDeferred && !execution.NotificationDelivered {
                        execution.NotificationDelivered = true
                        return ShellCompletion(execution.ShellId, execution.Id, execution.State)
                    }
                    return nil
                }
            })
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
