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

    public init(statePath string, pathStyle SessionPathStyle) {
        StatePath = statePath
        PathStyle = pathStyle
    }
}

public sealed class ProtocolSession {
    internal let Owner ProtocolConnection?
    public let MirroredState JsonElement
    public let LocalContext LocalSessionContext?

    public init(owner ProtocolConnection?, mirroredState JsonElement, localContext LocalSessionContext? = nil) {
        Owner = owner
        MirroredState = mirroredState
        LocalContext = localContext
    }
}

internal enum NativeHandlerKind { Server, Session, SessionWithContext }

internal class NativeHandler {
    internal let Kind NativeHandlerKind
    internal let Body Func[ProtocolSession?, JsonElement, CancellationToken, Task[JsonElement]]

    internal init(kind NativeHandlerKind, body Func[ProtocolSession?, JsonElement, CancellationToken, Task[JsonElement]]) {
        Kind = kind
        Body = body
    }
}

public sealed class NativeHandlerRegistry {
    internal let Handlers Dictionary[string, NativeHandler] = Dictionary[string, NativeHandler](StringComparer.Ordinal)
    internal let Direct Dictionary[string, NativeHandler] = Dictionary[string, NativeHandler](StringComparer.Ordinal)
    internal let LeafProvided HashSet[(string, string)] = HashSet[(string, string)]()
    internal let Outbound HashSet[(string, string)] = HashSet[(string, string)]()
    internal let EngineHandled HashSet[(string, string)] = HashSet[(string, string)]()

    public func RegisterServer(method string, body Func[JsonElement, CancellationToken, Task[JsonElement]]) {
        ArgumentNullException.ThrowIfNull(body)
        Add(Handlers, method, NativeHandler(NativeHandlerKind.Server, (_, args, token) -> body(args, token)))
    }

    public func RegisterSession(method string, body Func[ProtocolSession, JsonElement, CancellationToken, Task[JsonElement]]) {
        ArgumentNullException.ThrowIfNull(body)
        Add(Handlers, method, NativeHandler(NativeHandlerKind.Session, (session, args, token) -> body(session!!, args, token)))
    }

    public func RegisterSessionWithContext(method string, body Func[ProtocolSession, LocalSessionContext, JsonElement, CancellationToken, Task[JsonElement]]) {
        ArgumentNullException.ThrowIfNull(body)
        Add(Handlers, method, NativeHandler(NativeHandlerKind.SessionWithContext, (session, args, token) -> body(session!!, session!!.LocalContext!!, args, token)))
    }

    public func RegisterInProcessSession(method string, body Func[ProtocolSession, JsonElement, CancellationToken, Task[JsonElement]]) {
        ArgumentNullException.ThrowIfNull(body)
        Add(Direct, method, NativeHandler(NativeHandlerKind.Session, (session, args, token) -> body(session!!, args, token)))
    }

    public func DeclareLeafProvided(methodScope string, method string) {
        let _ = LeafProvided.Add((methodScope, method))
    }

    public func RegisterOutbound(methodScope string, method string) {
        let _ = Outbound.Add((methodScope, method))
    }

    public func RegisterEngineHandled(methodScope string, method string) {
        let _ = EngineHandled.Add((methodScope, method))
    }

    private func Add(target Dictionary[string, NativeHandler], method string, handler NativeHandler) {
        if !target.TryAdd(method, handler) {
            throw InvalidOperationException("Duplicate native handler '$method'.")
        }
    }
}
