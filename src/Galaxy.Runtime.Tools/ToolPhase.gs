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
                                 IsClaude bool = false, ToolCallRepairEnabled bool = false)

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
    func ConsumeAsync(execution ToolExecutionEnvelope, token CancellationToken) Task[JsonElement?];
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
                                  token CancellationToken, callbacks IToolPhaseCallbacks? = nil) Task[ToolPhaseOutcome] {
        let dispatch = ToolDispatch(batch.Inventory)
        let state = PhaseState(batch, dispatch, callbacks)
        for index in 0 ... batch.Precomputed.Count {
            await state.ConsumeAsync(index, batch.Precomputed[index], token).ConfigureAwait(false)
        }

        token.ThrowIfCancellationRequested()
        if !OnlyProgramChildren(batch) { callbacks?.ResetResponseThrottle() }
        let prepared = List[PreparedToolCall](batch.Executable.Count)
        for planned in SessionToolPlanning.PrepareCalls(batch.Executable) {
            token.ThrowIfCancellationRequested()
            prepared.Add(ToolBatchPreparation.Prepare(planned, dispatch, batch.IsClaude && batch.ToolCallRepairEnabled))
        }
        token.ThrowIfCancellationRequested()

        using let work = CancellationTokenSource.CreateLinkedTokenSource(token)
        let completed = Channel.CreateUnbounded[Completion]()
        let workers = List[Task](prepared.Count)
        try {
            for index in 0 ... prepared.Count {
                work.Token.ThrowIfCancellationRequested()
                workers.Add(RunAsync(index + batch.Precomputed.Count, prepared[index], dispatch, invoker,
                    backend, completed.Writer, work.Token))
            }
            for _ in 0 ... workers.Count {
                let completion = await completed.Reader.ReadAsync(token).ConfigureAwait(false)
                token.ThrowIfCancellationRequested()
                completion.Failure?.Throw()
                await state.ConsumeAsync(completion.Index, completion.Execution!!, token).ConfigureAwait(false)
            }
        } finally {
            try {
                if state.Results.Count != batch.Precomputed.Count + prepared.Count { work.Cancel() }
            } finally {
                await Task.WhenAll(workers).ConfigureAwait(false)
            }
        }
        token.ThrowIfCancellationRequested()
        return await state.FinalizeAsync(token).ConfigureAwait(false)
    }

    private data class Completion(Index int, Execution ToolExecutionEnvelope?,
                                  Failure System.Runtime.ExceptionServices.ExceptionDispatchInfo? = nil)

    private async func RunAsync(index int, call PreparedToolCall, dispatch ToolDispatch, invoker SessionToolInvoker,
                               backend IToolDispatchBackend, completed ChannelWriter[Completion],
                               token CancellationToken) Task {
        var completion Completion
        try {
            let result = await ExecuteAsync(call, dispatch, invoker, backend, token).ConfigureAwait(false)
            completion = Completion(index, AddNotes(result, call))
        } catch (failure Exception) {
            completion = Completion(index, nil, System.Runtime.ExceptionServices.ExceptionDispatchInfo.Capture(failure))
        }
        let _ = completed.TryWrite(completion)
    }

    private async func ExecuteAsync(call PreparedToolCall, dispatch ToolDispatch, invoker SessionToolInvoker,
                                   backend IToolDispatchBackend, token CancellationToken) Task[ToolExecutionEnvelope] {
        if let invalid = call.InvalidInput { return ToolExecutionEnvelope(0, call.Original, invalid) }
        let (prepared, failure) = dispatch.Prepare(call.Dispatch, backend as IToolFixtureRoute, call.Arguments)
        if let invalid = failure { return ToolExecutionEnvelope(0, call.Original, invalid) }
        let request = prepared!!
        let original = call.Original
        let name = request.Call.Input.Name!!
        let shellId = ShellId(request)
        let startsShell = shellId != nil && name is ("bash" or "powershell")
        using let command = if startsShell { shellCommands.TryAcquire(shellId!!) } else { nil }
        if startsShell && command == nil {
            let text = "<command with shellId: $shellId is already running, wait for output with read_$name, stop it with stop_$name tool>"
            return ToolExecutionEnvelope(0, original, ToolResult(text, ToolResultType.Failure))
        }
        using let write = if shellId != nil && name is ("write_bash" or "write_powershell") {
            await shellWrites.AcquireAsync([]string{shellId}, token).ConfigureAwait(false)
        } else { nil }
        using let path = if request.Route == ToolDispatchRoute.File && name != "view" {
            let provider = (backend as IToolMutationPaths) ??
                throw InvalidOperationException("The file backend must provide canonical write paths.")
            await paths.AcquireAsync(provider.CanonicalWritePaths(request), token).ConfigureAwait(false)
        } else { nil }
        token.ThrowIfCancellationRequested()
        if let denied = invoker.Denial(original, backend.PreparePermission(request)) { return denied }
        let genericDeadline = (request.Route == ToolDispatchRoute.Native && name != "tool_search_tool") ||
            (request.Route == ToolDispatchRoute.Shell && name is ("list_bash" or "list_powershell"))
        if !genericDeadline {
            // External tools have no deadline; operation-specific budgets belong to their drivers.
            return await invoker.DispatchAsync(original, request, backend, token).ConfigureAwait(false)
        }
        using let timeout = CancellationTokenSource(TimeSpan.FromMilliseconds(GenericTimeoutMs), clock)
        using let operation = CancellationTokenSource.CreateLinkedTokenSource(token, timeout.Token)
        try {
            return await invoker.DispatchAsync(original, request, backend, operation.Token).ConfigureAwait(false)
        } catch (OperationCanceledException) when timeout.IsCancellationRequested {
            token.ThrowIfCancellationRequested()
            return ToolExecutionEnvelope(GenericTimeoutMs, original,
                ToolResult("Tool execution timed out after $GenericTimeoutMs ms.", ToolResultType.Timeout))
        }
    }

    private func ShellId(request ToolDispatchRequest) string? {
        if request.Route == ToolDispatchRoute.Shell && request.Arguments is JsonElement args &&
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
    private let order []int = HistoryOrder(batch.HistoryOrder, batch.Precomputed.Count + batch.Executable.Count)
    private var userHalted bool = false
    private var responseEmitted bool = false

    internal async func ConsumeAsync(index int, result ToolExecutionEnvelope, token CancellationToken) Task {
        token.ThrowIfCancellationRequested()
        if let observer = callbacks {
            messages[index] = await observer.ConsumeAsync(result, token).ConfigureAwait(false)
        }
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
