package Galaxy.Runtime.Tools

import Galaxy.Base.Strings
import System
import System.Collections.Generic
import System.Text.Json
import System.Threading
import System.Threading.Channels
import System.Threading.Tasks

public data class PlannedToolCall(Call ToolCall, HasDuplicateId bool, InvalidInput ToolResult?)

public shared class SessionToolPlanning {
    public func PrepareCalls(calls IReadOnlyList[ToolCall]) IReadOnlyList[PlannedToolCall] {
        let ids = HashSet[string](StringComparer.Ordinal)
        let duplicates = HashSet[string](StringComparer.Ordinal)
        for call in calls {
            if !ids.Add(call.Id) { let _ = duplicates.Add(call.Id) }
        }
        let prepared = List[PlannedToolCall](calls.Count)
        for call in calls {
            let failure = if string.IsNullOrWhiteSpace(call.Input.Name) {
                MissingName()
            } else { nil }
            prepared.Add(PlannedToolCall(call, duplicates.Contains(call.Id), failure))
        }
        return prepared.AsReadOnly()
    }

    internal func MissingName() ToolResult ->
        ToolResult(InterfaceStrings.Format(StringKeys.SX_027), ToolResultType.Failure)
}

// HistoryOrder is a permutation of occurrence indices in Precomputed followed by Executable.
public data class ToolPhaseBatch(Precomputed IReadOnlyList[ToolExecutionEnvelope], Executable IReadOnlyList[ToolCall],
                                 Inventory ToolDispatchInventory, HistoryOrder IReadOnlyList[int]? = nil,
                                 IsClaude bool = false, ResolvedSessionFlags IReadOnlyDictionary[string, bool]? = nil,
                                 Validate Func[ToolCall, ToolDispatchRequest, string?]? = nil)

public data class ToolPhaseOutcome(UserHalted bool, ResponseEmitted bool, AppendedMessages IReadOnlyList[JsonElement],
                                    RefreshedToolDefinitions IReadOnlyList[ToolMetadataEntry]?,
                                    RefreshedSystemMessage IReadOnlyList[JsonElement]?, EffectiveToolCalls IReadOnlyList[ToolCall],
                                    Executions IReadOnlyList[ToolExecutionEnvelope])

public data class ToolPhaseFinalization(InjectedMessages IReadOnlyList[JsonElement],
                                         RefreshedToolDefinitions IReadOnlyList[ToolMetadataEntry]? = nil,
                                         RefreshedSystemMessage IReadOnlyList[JsonElement]? = nil,
                                         ResponseEmitted bool = false)

public interface IToolPhaseCallbacks {
    func ResetResponseThrottle();
    func PostProcessAsync(execution ToolExecutionEnvelope, token CancellationToken) Task[ToolExecutionEnvelope];
    // Record or enqueue the accepted result without waiting for post-processing or cancellation.
    func Deliver(execution ToolExecutionEnvelope) JsonElement?;
    func FinalizeAsync(token CancellationToken) Task[ToolPhaseFinalization];
}

// Reuse one sequencer for batches that share a workspace and shell registry.
public class ToolPhaseSequencer(clock TimeProvider, pathComparer StringComparer? = nil) {
    private const GenericTimeoutMs int32 = 30000
    private let paths ToolPhaseLocks = ToolPhaseLocks(pathComparer ??
        (if OperatingSystem.IsWindows() || OperatingSystem.IsMacOS() { StringComparer.OrdinalIgnoreCase }
         else { StringComparer.Ordinal }))
    private let shellWrites ToolPhaseLocks = ToolPhaseLocks(StringComparer.Ordinal)
    private let shellCommands ToolPhaseLocks = ToolPhaseLocks(StringComparer.Ordinal)

    shared {
        public func Denied(call ToolCall, reason string) ToolExecutionEnvelope ->
            ToolExecutionEnvelope(0, call, ToolResult(reason, ToolResultType.Denied))
    }

    public async func InvokeAsync(batch ToolPhaseBatch, invoker SessionToolInvoker, backend IToolDispatchBackend,
                                  token CancellationToken, callbacks IToolPhaseCallbacks? = nil,
                                  interrupted Func[IReadOnlyList[ToolCall], int64, Task]? = nil) Task[ToolPhaseOutcome] {
        let dispatch = ToolDispatch(batch.Inventory)
        using let work = CancellationTokenSource()
        let completed = CompletionQueue(token, work, clock)
        using let abort = token.Register(() -> completed.Abort())
        let state = PhaseState(batch, dispatch, callbacks)
        try {
            await ConsumePrecomputedAsync(batch, state, token).ConfigureAwait(false)
            let prepared = PrepareBatch(batch, dispatch, callbacks, token)
            await ExecuteBatchAsync(batch.Precomputed.Count, prepared, dispatch, invoker, backend, state, completed, token)
                .ConfigureAwait(false)
            token.ThrowIfCancellationRequested()
            return await state.FinalizeAsync(token).ConfigureAwait(false)
        } catch (OperationCanceledException) when token.IsCancellationRequested {
            let calls = state.InterruptedCalls()
            if interrupted != nil && calls.Count > 0 {
                await interrupted(calls, completed.ElapsedOnAbort()).ConfigureAwait(false)
            }
            rethrow
        }
    }

    private async func ConsumePrecomputedAsync(batch ToolPhaseBatch, state PhaseState, token CancellationToken) Task {
        var failure System.Runtime.ExceptionServices.ExceptionDispatchInfo? = nil
        for index in 0 ... batch.Precomputed.Count {
            let processingFailure = await state.ProcessAcceptedAsync(index, batch.Precomputed[index],
                failure == nil, token).ConfigureAwait(false)
            failure ??= processingFailure
        }
        token.ThrowIfCancellationRequested()
        failure?.Throw()
    }

    private func PrepareBatch(batch ToolPhaseBatch, dispatch ToolDispatch, callbacks IToolPhaseCallbacks?,
                              token CancellationToken) IReadOnlyList[PreparedToolCall] {
        token.ThrowIfCancellationRequested()
        if !OnlyProgramChildren(batch) { callbacks?.ResetResponseThrottle() }
        let repair = batch.IsClaude && batch.ResolvedSessionFlags is IReadOnlyDictionary[string, bool] flags &&
            flags.TryGetValue("TOOL_CALL_REPAIR", out let enabled) && enabled
        let prepared = List[PreparedToolCall](batch.Executable.Count)
        for planned in SessionToolPlanning.PrepareCalls(batch.Executable) {
            token.ThrowIfCancellationRequested()
            let call = ToolBatchPreparation.Prepare(planned, dispatch, repair)
            prepared.Add(call with { Validate = batch.Validate })
        }
        token.ThrowIfCancellationRequested()
        return prepared
    }

    private async func ExecuteBatchAsync(offset int, prepared IReadOnlyList[PreparedToolCall], dispatch ToolDispatch,
                                         invoker SessionToolInvoker, backend IToolDispatchBackend, state PhaseState,
                                         completed CompletionQueue, token CancellationToken) Task {
        let workers = StartInOrder(offset, prepared, dispatch, invoker, backend, completed, completed.WorkToken)
        let failure = await ConsumeCompletionsAsync(prepared.Count, completed, state, token).ConfigureAwait(false)
        try {
            await Task.WhenAll(workers).WaitAsync(token).ConfigureAwait(false)
        } catch (OperationCanceledException) when token.IsCancellationRequested {
            // Only phase-owned shell and external request cleanup must finish before the abort receipt.
            for index in 0 ... prepared.Count {
                if dispatch.OwnsAbortCleanup(prepared[index].Dispatch.Input.Name) {
                    await workers[index].ConfigureAwait(false)
                }
            }
        }
        token.ThrowIfCancellationRequested()
        failure?.Throw()
    }

    private func StartInOrder(offset int, prepared IReadOnlyList[PreparedToolCall], dispatch ToolDispatch,
                              invoker SessionToolInvoker, backend IToolDispatchBackend,
                              completed CompletionQueue, token CancellationToken) []Task {
        let workers = [prepared.Count]Task
        for index in 0 ... prepared.Count {
            workers[index] = RunAsync(offset + index, prepared[index], dispatch, invoker, backend, completed, token)
        }
        return workers
    }

    private async func ConsumeCompletionsAsync(count int, completed CompletionQueue, state PhaseState,
                                               token CancellationToken) Task[System.Runtime.ExceptionServices.ExceptionDispatchInfo?] {
        var failure System.Runtime.ExceptionServices.ExceptionDispatchInfo? = nil
        let stop Action = () -> completed.Stop()
        for _ in 0 ... count {
            guard let completion = await completed.ReadAsync().ConfigureAwait(false) else { break }
            if let executionFailure = completion.Failure {
                if !token.IsCancellationRequested && failure == nil {
                    failure = executionFailure
                    completed.Stop()
                }
                continue
            }
            let result = completion.Execution ?? throw InvalidOperationException("Expected a tool execution result.")
            let processingFailure = await state.ProcessAcceptedAsync(completion.Index, result,
                failure == nil, completed.WorkToken, stop).ConfigureAwait(false)
            failure ??= processingFailure
        }
        return failure
    }

    private data class Completion(Index int, Execution ToolExecutionEnvelope?,
                                  Failure System.Runtime.ExceptionServices.ExceptionDispatchInfo? = nil)

    private class CompletionQueue(turn CancellationToken, work CancellationTokenSource, clock TimeProvider) {
        private let admission object = Object()
        private let channel Channel[Completion] = Channel.CreateUnbounded[Completion]()
        private let started int64 = clock.GetTimestamp()
        private var abortedAt int64? = nil
        internal prop WorkToken CancellationToken -> work.Token

        internal func Abort() {
            lock admission { abortedAt ??= clock.GetTimestamp() }
            Stop()
        }

        internal func ElapsedOnAbort() int64 {
            lock admission { return int64(clock.GetElapsedTime(started, abortedAt ?? clock.GetTimestamp()).TotalMilliseconds) }
        }

        internal async func ReadAsync() Task[Completion?] {
            try { return await channel.Reader.ReadAsync().ConfigureAwait(false) }
            catch (ChannelClosedException) { return nil }
        }

        internal func Publish(completion Completion) {
            lock admission {
                // This check linearizes admission against abort. Closing the queue cannot revoke accepted entries.
                if !turn.IsCancellationRequested { let _ = channel.Writer.TryWrite(completion) }
            }
        }

        internal func Stop() {
            var sealedQueue bool
            lock admission { sealedQueue = channel.Writer.TryComplete() }
            if sealedQueue {
                try { work.Cancel() } catch (AggregateException) {
                    // All callbacks ran; preserve the original abort or failure.
                }
            }
        }
    }

    private async func RunAsync(index int, call PreparedToolCall, dispatch ToolDispatch, invoker SessionToolInvoker,
                               backend IToolDispatchBackend, completed CompletionQueue,
                               token CancellationToken) Task {
        var completion Completion
        try {
            let result = await ExecuteAsync(call, dispatch, invoker, backend, token).ConfigureAwait(false)
            completion = Completion(index, result)
        } catch (failure Exception) {
            completion = Completion(index, nil, System.Runtime.ExceptionServices.ExceptionDispatchInfo.Capture(failure))
        }
        completed.Publish(completion)
    }

    private async func ExecuteAsync(call PreparedToolCall, dispatch ToolDispatch, invoker SessionToolInvoker,
                                   backend IToolDispatchBackend, token CancellationToken) Task[ToolExecutionEnvelope] {
        token.ThrowIfCancellationRequested()
        if let invalid = call.InvalidInput { return ToolExecutionEnvelope(0, call.Original, invalid) }
        let (prepared, failure) = dispatch.Prepare(call.Dispatch, backend as IToolFixtureRoute, call.Arguments)
        if let invalid = failure { return ToolExecutionEnvelope(0, call.Original, invalid) }
        let request = prepared ?? throw InvalidOperationException("Dispatch preparation did not produce a request.")
        if let invalid = call.Validate?.Invoke(call.Original, request) {
            return ToolExecutionEnvelope(0, call.Original, ToolResult(invalid, ToolResultType.Failure))
        }
        let name = request.Call.Input.Name ?? throw InvalidOperationException("Expected a dispatch tool name.")
        if request.Route == ToolDispatchRoute.Shell {
            if name is ("bash" or "powershell") && ShellId(request) is string launchId {
                return await StartShellAsync(call, request, name, launchId, invoker, backend, token).ConfigureAwait(false)
            }
            if name is ("write_bash" or "write_powershell") && ShellId(request) is string writeId {
                return await WithLocksAsync(shellWrites, []string{writeId}, call, request, invoker, backend, token).ConfigureAwait(false)
            }
        }
        if request.Route == ToolDispatchRoute.File && name != "view" {
            let provider = (backend as IToolMutationPaths) ??
                throw InvalidOperationException("The file backend must provide canonical write paths.")
            return await WithLocksAsync(paths, provider.CanonicalWritePaths(request), call, request,
                invoker, backend, token).ConfigureAwait(false)
        }
        return await DispatchPreparedAsync(call, request, invoker, backend, token).ConfigureAwait(false)
    }

    private async func StartShellAsync(call PreparedToolCall, request ToolDispatchRequest, name string, shellId string,
                                      invoker SessionToolInvoker, backend IToolDispatchBackend,
                                      token CancellationToken) Task[ToolExecutionEnvelope] {
        using let command = shellCommands.TryAcquire(shellId)
        if command == nil {
            let text = "<command with shellId: $shellId is already running, wait for output with read_$name, stop it with stop_$name tool>"
            return ToolExecutionEnvelope(0, call.Original, ToolResult(text, ToolResultType.Failure))
        }
        return await DispatchPreparedAsync(call, request, invoker, backend, token).ConfigureAwait(false)
    }

    private async func WithLocksAsync(locks ToolPhaseLocks, keys IReadOnlyList[string], call PreparedToolCall,
                                      request ToolDispatchRequest, invoker SessionToolInvoker, backend IToolDispatchBackend,
                                      token CancellationToken) Task[ToolExecutionEnvelope] {
        using let lease = await locks.AcquireAsync(keys, token).ConfigureAwait(false)
        return await DispatchPreparedAsync(call, request, invoker, backend, token).ConfigureAwait(false)
    }

    private async func DispatchPreparedAsync(call PreparedToolCall, request ToolDispatchRequest, invoker SessionToolInvoker,
                                             backend IToolDispatchBackend, token CancellationToken) Task[ToolExecutionEnvelope] {
        token.ThrowIfCancellationRequested()
        if let denied = invoker.Denial(call.Original, backend.PreparePermission(request)) { return denied }
        let result = if UsesGenericDeadline(request) {
            await WithDeadlineAsync(call.Original, request, invoker, backend, token).ConfigureAwait(false)
        } else {
            await invoker.DispatchAsync(call.Original, request, backend, token).ConfigureAwait(false)
        }
        return if result.Dispatched { AddNotes(result, call) } else { result }
    }

    private func UsesGenericDeadline(request ToolDispatchRequest) bool {
        let name = request.Call.Input.Name
        return switch request.Route {
            case ToolDispatchRoute.Native: name is not ("tool_search_tool" or "read_agent")
            case ToolDispatchRoute.Shell: name is ("list_bash" or "list_powershell")
            // File and search drivers own their budgets. External SDK tools have none.
            default: false
        }
    }

    private async func WithDeadlineAsync(original ToolCall, request ToolDispatchRequest, invoker SessionToolInvoker,
                                         backend IToolDispatchBackend, token CancellationToken) Task[ToolExecutionEnvelope] {
        using let timeout = CancellationTokenSource(TimeSpan.FromMilliseconds(GenericTimeoutMs), clock)
        using let operation = CancellationTokenSource.CreateLinkedTokenSource(token, timeout.Token)
        try {
            return await invoker.DispatchAsync(original, request, backend, operation.Token).ConfigureAwait(false)
        } catch (OperationCanceledException) {
            if !timeout.IsCancellationRequested { rethrow }
            token.ThrowIfCancellationRequested()
            return ToolExecutionEnvelope(GenericTimeoutMs, original,
                ToolResult(InterfaceStrings.Format(StringKeys.S08_177), ToolResultType.Timeout), Dispatched: true)
        }
    }

    private func ShellId(request ToolDispatchRequest) string? {
        if request.Arguments is JsonElement args &&
            args.TryGetProperty("shellId", out let id) { return id.GetString() }
        return nil
    }

    private func AddNotes(result ToolExecutionEnvelope, call PreparedToolCall) ToolExecutionEnvelope {
        if call.AliasNote == nil && call.RepairNote == nil { return result }
        var text = result.ToolResult.TextResultForLlm
        if let alias = call.AliasNote { text += "\n\n" + alias }
        if let repair = call.RepairNote { text += "\n\n" + repair }
        return result with { ToolResult = result.ToolResult with { TextResultForLlm = text } }
    }

    private func OnlyProgramChildren(batch ToolPhaseBatch) bool {
        for call in batch.Executable { if call.Caller == nil { return false } }
        for result in batch.Precomputed { if result.OriginalCall.Caller == nil { return false } }
        return batch.Executable.Count + batch.Precomputed.Count != 0
    }
}

internal class PhaseState(batch ToolPhaseBatch, dispatch ToolDispatch, callbacks IToolPhaseCallbacks?) {
    internal let Results List[ToolExecutionEnvelope] = List[ToolExecutionEnvelope]()
    private let messages []JsonElement? = [batch.Precomputed.Count + batch.Executable.Count]JsonElement?
    private let accepted []bool = [batch.Precomputed.Count + batch.Executable.Count]bool
    private let order []int = HistoryOrder(batch.HistoryOrder, batch.Precomputed.Count + batch.Executable.Count)
    private var userHalted bool = false
    private var responseEmitted bool = false

    internal async func ProcessAcceptedAsync(index int, result ToolExecutionEnvelope, process bool,
                                             token CancellationToken, stop Action? = nil)
        Task[System.Runtime.ExceptionServices.ExceptionDispatchInfo?] {
        accepted[index] = true
        var effective = result
        var failure System.Runtime.ExceptionServices.ExceptionDispatchInfo? = nil
        let publication = callbacks as ToolResultPostProcessing
        let processingToken = publication?.AcceptedProcessingToken(token) ?? token
        let shouldProcess = process && !processingToken.IsCancellationRequested
        if shouldProcess && callbacks is IToolPhaseCallbacks observer {
            try { effective = await observer.PostProcessAsync(result, processingToken).ConfigureAwait(false) }
            catch (error Exception) {
                stop?.Invoke()
                failure = System.Runtime.ExceptionServices.ExceptionDispatchInfo.Capture(error)
            }
        }
        try {
            if publication != nil {
                Settle(effective)
                publication.Settle(effective)
                if !shouldProcess || failure != nil { effective = ToolResultPostProcessing.Withheld(result) }
                let prepared = publication.Project(effective)
                await publication.PublishAsync(prepared).ConfigureAwait(false)
                messages[index] = prepared.Message.Message
            } else {
                messages[index] = callbacks?.Deliver(effective)
                Settle(effective)
            }
        }
        catch (error Exception) {
            stop?.Invoke()
            failure ??= System.Runtime.ExceptionServices.ExceptionDispatchInfo.Capture(error)
        }
        return failure
    }

    internal func InterruptedCalls() IReadOnlyList[ToolCall] {
        let calls = List[ToolCall]()
        for index in order {
            if index >= batch.Precomputed.Count && !accepted[index] {
                calls.Add(batch.Executable[index - batch.Precomputed.Count])
            }
        }
        return calls.AsReadOnly()
    }

    private func Settle(result ToolExecutionEnvelope) {
        Results.Add(result)
        if result.ToolResult.ResultType == ToolResultType.Rejected { userHalted = true }
        if result.ToolResult.ResultType == ToolResultType.Success && result.OriginalCall.Input.Name is string name &&
            dispatch.Metadata(name)?.Value is JsonElement metadata &&
            metadata.TryGetProperty("isTerminal", out let terminal) && terminal.ValueKind == JsonValueKind.True {
            responseEmitted = true
        }
    }

    internal async func FinalizeAsync(token CancellationToken) Task[ToolPhaseOutcome] {
        let appended = List[JsonElement]()
        let effective = List[ToolCall](order.Length)
        for index in order {
            if let message = messages[index] { appended.Add(message) }
            effective.Add(if index < batch.Precomputed.Count { batch.Precomputed[index].OriginalCall }
                else { batch.Executable[index - batch.Precomputed.Count] })
        }
        let final = if let observer = callbacks { await observer.FinalizeAsync(token).ConfigureAwait(false) } else { nil }
        token.ThrowIfCancellationRequested()
        if final != nil { appended.AddRange(final.InjectedMessages) }
        return ToolPhaseOutcome(userHalted, responseEmitted || final?.ResponseEmitted == true, appended.AsReadOnly(),
            final?.RefreshedToolDefinitions, final?.RefreshedSystemMessage, effective.AsReadOnly(), Results.AsReadOnly())
    }

    shared {
        private func HistoryOrder(requested IReadOnlyList[int]?, count int) []int {
            let order = [count]int
            if requested == nil {
                for index in 0 ... count { order[index] = index }
                return order
            }
            if requested.Count != count { throw ArgumentException("History order must include each call occurrence.") }
            let seen = HashSet[int]()
            for index in 0 ... count {
                let position = requested[index]
                if position < 0 || position >= count || !seen.Add(position) {
                    throw ArgumentException("History order must include each call occurrence.")
                }
                order[index] = position
            }
            return order
        }
    }
}
