package Galaxy.Runtime.Core

import System
import System.Collections.Generic
import System.Text.Json
import System.Threading
import System.Threading.Tasks

public enum SessionPathStyle { Posix, Windows }

public sealed class LocalSessionContext {
    public let StatePath string
    public let PathStyle SessionPathStyle

    internal init(statePath string, pathStyle SessionPathStyle) {
        StatePath = statePath
        PathStyle = pathStyle
    }
}

internal enum NativeHandlerKind { Server, Session, SessionWithContext, SessionSendWithResponseSchema }

internal class NativeHandler {
    internal let Kind NativeHandlerKind
    internal let Body Func[ConnectionScope, SessionScope?, JsonElement, CancellationToken, bool, Task[JsonElement]]

    internal init(kind NativeHandlerKind, body Func[ConnectionScope, SessionScope?, JsonElement, CancellationToken, bool, Task[JsonElement]]) {
        Kind = kind
        Body = body
    }
}

public sealed class NativeHandlerRegistry {
    internal let Handlers Dictionary[string, NativeHandler] = Dictionary[string, NativeHandler](StringComparer.Ordinal)
    internal let LeafProvided HashSet[(string, string)] = HashSet[(string, string)]()
    internal let Outbound HashSet[(string, string)] = HashSet[(string, string)]()
    internal let EngineHandled HashSet[(string, string)] = HashSet[(string, string)]()
    internal let EngineRequests HashSet[(string, string)] = HashSet[(string, string)]()

    internal init() { }

    public func RegisterServer(method string, body Func[JsonElement, CancellationToken, Task[JsonElement]]) {
        ArgumentNullException.ThrowIfNull(body)
        RegisterServerWithConnection(method, (_, args, token) -> body.Invoke(args, token))
    }

    internal func RegisterServerWithConnection(method string, body Func[ConnectionScope, JsonElement, CancellationToken, Task[JsonElement]]) {
        Add(method, NativeHandler(NativeHandlerKind.Server, (connection, _, args, token, _) -> body.Invoke(connection, args, token)))
    }

    public func RegisterSession(method string, body Func[JsonElement, JsonElement, CancellationToken, Task[JsonElement]]) {
        ArgumentNullException.ThrowIfNull(body)
        Add(method, NativeHandler(NativeHandlerKind.Session, (_, session, args, token, _) -> body.Invoke(session!!.MirroredState, args, token)))
    }

    internal func RegisterSessionWithScope(method string, body Func[SessionScope, JsonElement, CancellationToken, Task[JsonElement]]) {
        RegisterSessionWithConnection(method, (_, session, args, token) -> body.Invoke(session, args, token))
    }

    internal func RegisterSessionWithConnection(method string,
        body Func[ConnectionScope, SessionScope, JsonElement, CancellationToken, Task[JsonElement]]) {
        Add(method, NativeHandler(NativeHandlerKind.Session, (connection, session, args, token, _) -> body.Invoke(connection, session!!, args, token)))
    }

    internal func RegisterSendWithResponseSchema(
        body Func[ConnectionScope, SessionScope, JsonElement, CancellationToken, bool, Task[JsonElement]]) {
        Add("session.send", NativeHandler(NativeHandlerKind.SessionSendWithResponseSchema,
            (connection, session, args, token, wrapped) -> body.Invoke(connection, session!!, args, token, wrapped)))
    }

    public func RegisterSessionWithContext(method string,
            body Func[JsonElement, LocalSessionContext, JsonElement, CancellationToken, Task[JsonElement]]) {
        ArgumentNullException.ThrowIfNull(body)
        Add(method, NativeHandler(NativeHandlerKind.SessionWithContext,
            (_, session, args, token, _) -> body.Invoke(session!!.MirroredState, session!!.LocalContext!!, args, token)))
    }

    public func DeclareLeafProvided(methodScope string, method string) {
        let _ = LeafProvided.Add((methodScope, method))
    }

    public func RegisterOutbound(methodScope string, method string) {
        let _ = Outbound.Add((methodScope, method))
    }

    internal func RegisterEngineHandled(methodScope string, method string) {
        let _ = EngineHandled.Add((methodScope, method))
    }

    internal func RegisterEngineRequest(methodScope string, method string) {
        let _ = EngineRequests.Add((methodScope, method))
        RegisterEngineHandled(methodScope, method)
    }

    private func Add(method string, handler NativeHandler) {
        ArgumentException.ThrowIfNullOrWhiteSpace(method)
        if !Handlers.TryAdd(method, handler) {
            throw InvalidOperationException("Duplicate native handler '$method'.")
        }
    }
}
