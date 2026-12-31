package Galaxy.Runtime.Tools

import Galaxy.Base.Strings
import System
import System.Collections.Generic
import System.Text.Json
import System.Threading
import System.Threading.Tasks

public abstract class ToolPermissionRequest(Kind string, ToolCallId string?) {}

public data class ShellPermissionCommand(Identifier string, ReadOnly bool, AllowMatchIdentifier string? = nil)
public data class ShellPermissionUrl(Url string)
public data class ShellPermissionStdin(ShellId string, Command string)

public class ShellPermissionRequest(FullCommandText string, Intention string, Commands IReadOnlyList[ShellPermissionCommand],
                                    PossiblePaths IReadOnlyList[string], PossibleUrls IReadOnlyList[ShellPermissionUrl],
                                    HasWriteFileRedirection bool, CanOfferSessionApproval bool, ToolCallId string? = nil,
                                    RequestSandboxBypass bool? = nil, RequestSandboxPermissive bool? = nil,
                                    RequestSandboxBypassReason string? = nil, SandboxPathGrant JsonElement? = nil,
                                    StdinFor ShellPermissionStdin? = nil) : ToolPermissionRequest("shell", ToolCallId) {}

public class WritePermissionRequest(FileName string, Diff string, Intention string, CanOfferSessionApproval bool,
                                     ToolCallId string? = nil, NewFileContents string? = nil,
                                     FileEdits IReadOnlyList[ToolFileEdit]? = nil) : ToolPermissionRequest("write", ToolCallId) {}

public class ReadPermissionRequest(Path string, Intention string, ToolCallId string? = nil)
    : ToolPermissionRequest("read", ToolCallId) {}

public class UrlPermissionRequest(Url string, Intention string, RequestSandboxBypass bool? = nil,
                                   RedirectedFrom string? = nil, ToolCallId string? = nil)
    : ToolPermissionRequest("url", ToolCallId) {}

public class McpPermissionRequest(ServerName string, ToolName string, ToolTitle string, ReadOnly bool,
                                   Args JsonElement? = nil, ToolCallId string? = nil)
    : ToolPermissionRequest("mcp", ToolCallId) {}

public class MemoryPermissionRequest(Subject string, Fact string, Citations string, ToolCallId string? = nil)
    : ToolPermissionRequest("memory", ToolCallId) {}

public class CustomToolPermissionRequest(ToolName string, ToolDescription string, Args JsonElement? = nil,
                                          SkipPermission bool? = nil, ToolCallId string? = nil)
    : ToolPermissionRequest("custom-tool", ToolCallId) {}

public enum ToolPermissionOutcome {
    UserNotAvailable, Approved, Denied, Rejected
}

public class ToolPermissionDecision {
    public let Outcome ToolPermissionOutcome
    internal let Message string?

    private init(outcome ToolPermissionOutcome, message string? = nil) {
        Outcome = outcome
        Message = message
    }

    shared {
        public func Approve() ToolPermissionDecision -> ToolPermissionDecision(ToolPermissionOutcome.Approved)
        public func Deny(message string) ToolPermissionDecision -> ToolPermissionDecision(ToolPermissionOutcome.Denied, message)
        public func Reject(message string) ToolPermissionDecision -> ToolPermissionDecision(ToolPermissionOutcome.Rejected, message)
        public func NoResponder() ToolPermissionDecision -> ToolPermissionDecision(ToolPermissionOutcome.UserNotAvailable)
    }
}

public interface IToolPermissionGate {
    func Evaluate(request ToolPermissionRequest) ToolPermissionDecision;
}

public class SessionToolInvoker(gate IToolPermissionGate? = nil, output IToolOutputProcessor? = nil) {
    public func Invoke(call ToolCall, request ToolPermissionRequest,
                       dispatch Func[ToolCall, ToolExecutionEnvelope]) ToolExecutionEnvelope {
        return Denial(call, request) ?? dispatch(call)
    }

    public async func InvokeAsync(call ToolCall, inventory ToolDispatchInventory, backend IToolDispatchBackend,
                            token CancellationToken) Task[ToolExecutionEnvelope] {
        token.ThrowIfCancellationRequested()
        let (request, failure) = ToolDispatch(inventory).Prepare(call, backend as IToolFixtureRoute)
        if failure != nil { return ToolExecutionEnvelope(0, call, failure) }
        let prepared = request ?? throw InvalidOperationException("Dispatch preparation did not produce a request.")
        let denial = Denial(call, backend.PreparePermission(prepared))
        if denial != nil { return denial }
        return await DispatchAsync(call, prepared, backend, token).ConfigureAwait(false)
    }

    internal async func DispatchAsync(call ToolCall, request ToolDispatchRequest, backend IToolDispatchBackend,
                                     token CancellationToken) Task[ToolExecutionEnvelope] {
        token.ThrowIfCancellationRequested()
        using let occurrence = output?.StartCall(call.Id, call.Input.Name)
        let bound = if occurrence == nil { request } else { request with { ReadObserver = occurrence } }
        let result = await backend.DispatchAsync(bound, token).ConfigureAwait(false)
        token.ThrowIfCancellationRequested()
        let shaped = ToolResultShaping.Shape(call, result)
        if occurrence == nil { return shaped }
        if ToolResultShaping.Skips(call, result.Result) { return shaped }
        let processed = await occurrence.ProcessAsync(result.Result.TextResultForLlm, result.Result.SessionLog, token)
            .ConfigureAwait(false)
        return ToolResultShaping.Apply(shaped, processed)
    }

    internal func Denial(call ToolCall, request ToolPermissionRequest) ToolExecutionEnvelope? {
        let decision = Evaluate(request)
        if decision.Outcome == ToolPermissionOutcome.Approved { return nil }
        let text = decision.Message ?? InterfaceStrings.Format("S09-003")
        let detail = if decision.Outcome == ToolPermissionOutcome.UserNotAvailable {
            text.Substring(0, text.IndexOf('.'))
        } else { text }
        let kind = if decision.Outcome == ToolPermissionOutcome.Rejected { ToolResultType.Rejected } else { ToolResultType.Denied }
        return ToolExecutionEnvelope(0, call, ToolResult(text, kind, SessionLog: detail, Error: detail))
    }

    public func Evaluate(request ToolPermissionRequest) ToolPermissionDecision ->
        gate?.Evaluate(request) ?? ToolPermissionDecision.NoResponder()
}
