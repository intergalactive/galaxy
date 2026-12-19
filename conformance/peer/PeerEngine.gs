package Galaxy.Conformance.Peer

import Galaxy.Conformance.Patterns
import System
import System.Collections.Generic
import System.IO
import System.Linq
import System.Text.Json
import System.Threading
import System.Threading.Tasks

public data class PeerRunOutcome(ExitCode int32, ExplicitExit bool)

internal class StoredClientRequest {
    internal let Id JsonElement
    internal let IdKey string
    internal let Method string
    internal let RawId string
    internal var Replied bool = false

    internal init(id JsonElement, idKey string, method string, rawId string?) {
        Id = id.Clone()
        IdKey = idKey
        Method = method
        RawId = rawId ?? id.GetRawText()
    }
}

internal class StoredPeerRequest {
    internal let Id JsonElement
    internal let IdKey string
    internal let Method string
    internal var Answered bool = false

    internal init(id JsonElement, idKey string, method string) {
        Id = id.Clone()
        IdKey = idKey
        Method = method
    }
}

internal data class ValidatedClientFrame(Frame JsonElement, Kind FrameKind, RawId string?)

public class PeerEngine {
    private let validator ApiSchemaValidator
    private let transport IPeerTransport
    private let stepWaiter IStepWaiter?
    private let clock TimeProvider
    private let waitForEof bool
    private let matcher PatternMatcher = PatternMatcher()
    private let clientRequests Dictionary[string, StoredClientRequest] = Dictionary[string, StoredClientRequest](StringComparer.Ordinal)
    private let inFlightClientIds HashSet[string] = HashSet[string](StringComparer.Ordinal)
    private let peerRequests Dictionary[string, StoredPeerRequest] = Dictionary[string, StoredPeerRequest](StringComparer.Ordinal)
    private let pendingPeerRequestsById Dictionary[string, string] = Dictionary[string, string](StringComparer.Ordinal)
    private let emptyObject JsonElement = PeerJson.Parse("{}")
    private var nextPeerRequestId int64 = 1

    public init(
        validator ApiSchemaValidator,
        transport IPeerTransport,
        stepWaiter IStepWaiter?,
        clock TimeProvider,
        waitForEof bool
    ) {
        this.validator = validator
        this.transport = transport
        this.stepWaiter = stepWaiter
        this.clock = clock
        this.waitForEof = waitForEof
    }

    public async func RunAsync(script JsonElement, token CancellationToken) Task[PeerRunOutcome] {
        if script.ValueKind != JsonValueKind.Array {
            throw InvalidDataException("PeerScript must be a JSON array")
        }
        for index in 0 ... script.GetArrayLength() {
            let entry = script[index]
            if entry.ValueKind != JsonValueKind.Object || entry.GetPropertyCount() != 1 {
                throw InvalidDataException("PeerScript entry #$index must be a single-key object")
            }
            let field = entry.EnumerateObject().First()
            let kind = field.Name
            let payload = field.Value
            switch kind {
                case "expect" {
                    await HandleExpectAsync(payload, token)
                }
                case "anyOrder" {
                    await HandleAnyOrderAsync(payload, token)
                }
                case "reply" {
                    await HandleReplyAsync(payload, token)
                }
                case "send" {
                    await HandleSendAsync(payload, token)
                }
                case "expectResponse" {
                    await HandleExpectResponseAsync(payload, token)
                }
                case "expectCancel" {
                    await HandleExpectCancelAsync(payload, token)
                }
                case "wait" {
                    await HandleWaitAsync(payload, token)
                }
                case "stderr" {
                    await transport.WriteStderrLineAsync(payload.GetProperty("text").GetString()!!, token)
                }
                case "stdout" {
                    let line = payload.GetProperty("text").GetString()!!
                    StreamPeerTransport.ValidateStdoutLine(line)
                    await transport.WriteStdoutLineAsync(line, token)
                }
                case "closeTransport" {
                    await SealInboundAsync(token)
                    EnsureNoQueuedInboundFrames("closeTransport")
                    await transport.CloseTransportAsync(token)
                }
                case "exit" {
                    await SealInboundAsync(token)
                    EnsureNoQueuedInboundFrames("exit")
                    if !ExactJsonNumber.TryGetInt32(payload.GetProperty("code"), out let code) {
                        throw InvalidDataException("exit code must be a signed 32-bit integer")
                    }
                    return PeerRunOutcome(code, true)
                }
                case "quiet" {
                    let ms = DurationMilliseconds(payload.GetProperty("ms"))
                    await transport.CheckQuietAsync(TimeSpan.FromMilliseconds(ms), clock, token)
                }
                default {
                    throw InvalidDataException("PeerScript entry #$index has unknown kind '$kind'")
                }
            }
        }

        if waitForEof && !transport.IsClosed() {
            let trailing = await transport.ReadFrameAsync(token)
            if trailing.ValueKind != JsonValueKind.Undefined {
                let _ = validator.ValidateClientToPeer(trailing, pendingPeerRequestsById)
                let method = if trailing.ValueKind == JsonValueKind.Object &&
                                trailing.TryGetProperty("method", out let m) &&
                                m.ValueKind == JsonValueKind.String {
                    " for method '${m.GetString()!!}'"
                } else {
                    ""
                }
                throw InvalidDataException("unexpected trailing frame arrived after PeerScript completed$method")
            }
        }
        return PeerRunOutcome(0, false)
    }

    private func SealInboundAsync(token CancellationToken) Task {
        if let source = transport as StreamPeerTransport {
            return source.SealInboundAsync(token)
        }
        return Task.CompletedTask
    }

    private func EnsureNoQueuedInboundFrames(context string) {
        while transport.TryReadQueuedFrame(out let queued) {
            let kind = validator.ValidateClientToPeer(queued, pendingPeerRequestsById)
            if kind == FrameKind.Request && !(transport is StreamPeerTransport) {
                let idEl = queued.GetProperty("id")
                let idKey = ApiSchemaValidator.RequestIdKey(idEl)
                if inFlightClientIds.Contains(idKey) {
                    throw InvalidDataException("client->peer: duplicate in-flight request id ${idEl.GetRawText()}")
                }
            }
            let method = if queued.ValueKind == JsonValueKind.Object &&
                            queued.TryGetProperty("method", out let m) &&
                            m.ValueKind == JsonValueKind.String {
                " for method '${m.GetString()!!}'"
            } else {
                ""
            }
            throw InvalidDataException("unexpected queued inbound frame$method received before $context")
        }
    }

    private async func ReadValidatedClientFrameAsync(context string, token CancellationToken) Task[(JsonElement, FrameKind, string?)] {
        let (frame, rawId) = if let source = transport as StreamPeerTransport {
            await source.ReadWireFrameAsync(token)
        } else { (await transport.ReadFrameAsync(token), nil) }
        if frame.ValueKind == JsonValueKind.Undefined {
            throw EndOfStreamException("unexpected EOF while waiting for $context")
        }
        let kind = validator.ValidateClientToPeer(frame, pendingPeerRequestsById)
        if kind == FrameKind.Request && !(transport is StreamPeerTransport) {
            let idEl = frame.GetProperty("id")
            let idKey = ApiSchemaValidator.RequestIdKey(idEl)
            if !inFlightClientIds.Add(idKey) {
                throw InvalidDataException("client->peer: duplicate in-flight request id ${idEl.GetRawText()}")
            }
        }
        return (frame, kind, rawId)
    }

    private async func HandleExpectAsync(payload JsonElement, token CancellationToken) Task {
        let expectedMethod = payload.GetProperty("method").GetString()!!
        let (frame, kind, rawId) = await ReadValidatedClientFrameAsync("expect '$expectedMethod'", token)
        if kind != FrameKind.Request && kind != FrameKind.Notification {
            throw InvalidDataException("expect '$expectedMethod': expected request or notification, got response")
        }
        MatchExpect(payload, frame, kind, rawId)
    }

    private func MatchExpect(payload JsonElement, frame JsonElement, kind FrameKind, rawId string?) {
        let expectedMethod = payload.GetProperty("method").GetString()!!
        let actualMethod = frame.GetProperty("method").GetString()!!
        if actualMethod != expectedMethod {
            throw InvalidDataException("expect: expected method '$expectedMethod', got '$actualMethod'")
        }
        if payload.TryGetProperty("as", out let aliasEl) {
            let alias = aliasEl.GetString()!!
            if kind != FrameKind.Request {
                throw InvalidDataException("expect '$expectedMethod' with 'as: $alias': received notification without id")
            }
            if clientRequests.ContainsKey(alias) {
                throw InvalidDataException("expect '$expectedMethod': duplicate request alias '$alias'")
            }
        }
        if payload.TryGetProperty("params", out let expectedParams) {
            let actualParams = ExtractFrameParams(frame)
            matcher.Match(expectedParams, actualParams)
        }
        if payload.TryGetProperty("as", out let aliasEl2) {
            let alias = aliasEl2.GetString()!!
            let idEl = frame.GetProperty("id")
            clientRequests.Add(alias, StoredClientRequest(idEl, ApiSchemaValidator.RequestIdKey(idEl), actualMethod, rawId))
        }
    }

    private async func HandleAnyOrderAsync(payload JsonElement, token CancellationToken) Task {
        if payload.ValueKind != JsonValueKind.Array || payload.GetArrayLength() == 0 {
            throw InvalidDataException("anyOrder requires a non-empty array of expect entries")
        }
        if payload.GetArrayLength() > 256 {
            throw InvalidDataException("anyOrder supports at most 256 expectations")
        }
        let entries = List[JsonElement]()
        let methodCounts = Dictionary[string, int32](StringComparer.Ordinal)
        let aliases = HashSet[string](StringComparer.Ordinal)
        for item in payload.EnumerateArray() {
            if item.ValueKind != JsonValueKind.Object || !item.TryGetProperty("expect", out let expectEntry) {
                throw InvalidDataException("anyOrder items must be expect entries")
            }
            entries.Add(expectEntry)
            if expectEntry.TryGetProperty("as", out let alias) {
                let name = alias.GetString()!!
                if clientRequests.ContainsKey(name) || !aliases.Add(name) {
                    throw InvalidDataException("anyOrder: duplicate request alias")
                }
            }
            let method = expectEntry.GetProperty("method").GetString()!!
            methodCounts[method] = methodCounts.GetValueOrDefault(method, 0) + 1
        }

        // Validate and collect all N frames, failing fast if a frame's method cannot fit any remaining slot.
        let received = List[ValidatedClientFrame]()
        let seenCounts = Dictionary[string, int32](StringComparer.Ordinal)
        for i in 0 ... entries.Count {
            let (frame, kind, rawId) = await ReadValidatedClientFrameAsync("anyOrder (${entries.Count - i} remaining)", token)
            if kind != FrameKind.Request && kind != FrameKind.Notification {
                throw InvalidDataException("anyOrder: expected request or notification, got response")
            }
            let actualMethod = frame.GetProperty("method").GetString()!!
            let allowed = methodCounts.GetValueOrDefault(actualMethod, 0)
            let soFar = seenCounts.GetValueOrDefault(actualMethod, 0) + 1
            if soFar > allowed {
                let expected = string.Join(", ", entries.Select(x -> x.GetProperty("method").GetString()!!))
                throw InvalidDataException("anyOrder: received unexpected '$actualMethod'; expecting [$expected]")
            }
            seenCounts[actualMethod] = soFar
            received.Add(ValidatedClientFrame(frame, kind, rawId))
        }

        AssignAnyOrder(entries, received, token)
    }

    private func AssignAnyOrder(entries List[JsonElement], received List[ValidatedClientFrame], token CancellationToken) {
        let candidates = List[List[int32]]()
        for i in 0 ... entries.Count {
            let entry = entries[i]
            let method = entry.GetProperty("method").GetString()!!
            let needsId = entry.TryGetProperty("as", out _)
            let hasParams = entry.TryGetProperty("params", out let expected)
            let viable = List[int32]()
            for j in 0 ... received.Count {
                token.ThrowIfCancellationRequested()
                let item = received[j]
                if item.Frame.GetProperty("method").GetString() == method && (!needsId || item.Kind == FrameKind.Request) &&
                   (!hasParams || matcher.CouldMatch(expected, ExtractFrameParams(item.Frame))) {
                    viable.Add(j)
                }
            }
            if viable.Count == 0 {
                throw InvalidDataException("anyOrder: no candidate frame for expectation ${i + 1}")
            }
            candidates.Add(viable)
        }

        let used = [entries.Count]bool
        let assignment = [entries.Count]int32
        var budget = 100000
        let solved = SolveAnyOrder(received, entries, candidates, 0, used, assignment, matcher, token, ref budget)
        if let committed = solved {
            matcher.CopyFrom(committed)
            for i in 0 ... entries.Count {
                if entries[i].TryGetProperty("as", out let alias) {
                    let item = received[assignment[i]]
                    let frame = item.Frame
                    let id = frame.GetProperty("id")
                    clientRequests.Add(alias.GetString()!!, StoredClientRequest(id, ApiSchemaValidator.RequestIdKey(id),
                                                                               frame.GetProperty("method").GetString()!!, item.RawId))
                }
            }
            return
        }
        throw InvalidDataException("anyOrder: no valid assignment satisfies all expectations and capture references")
    }

    private func SolveAnyOrder(
        received List[ValidatedClientFrame],
        entries List[JsonElement],
        candidates List[List[int32]],
        slot int32,
        used []bool,
        assignment []int32,
        currentMatcher PatternMatcher,
        token CancellationToken,
        ref budget int32
    ) PatternMatcher? {
        if slot == entries.Count {
            return currentMatcher
        }
        let hasParams = entries[slot].TryGetProperty("params", out let expected)
        for i in candidates[slot] {
            token.ThrowIfCancellationRequested()
            budget--
            if budget < 0 {
                throw InvalidDataException("anyOrder: matching search budget exceeded")
            }
            if used[i] {
                continue
            }
            let branchMatcher = if hasParams { currentMatcher.Clone() } else { currentMatcher }
            if hasParams {
                try {
                    branchMatcher.Match(expected, ExtractFrameParams(received[i].Frame))
                } catch (InvalidDataException) {
                    continue
                }
            }
            used[i] = true
            assignment[slot] = i
            if let result = SolveAnyOrder(received, entries, candidates, slot + 1, used, assignment, branchMatcher, token, ref budget) {
                return result
            }
            used[i] = false
        }
        return nil
    }

    private async func HandleReplyAsync(payload JsonElement, token CancellationToken) Task {
        let target = payload.GetProperty("to").GetString()!!
        if !clientRequests.TryGetValue(target, out let stored) {
            throw InvalidDataException("reply: unknown stored request '$target'")
        }
        if stored.Replied {
            throw InvalidDataException("reply: request '$target' was already answered")
        }
        let hasResult = payload.TryGetProperty("result", out let rawResult)
        let hasError = payload.TryGetProperty("error", out let rawError)
        if hasResult == hasError {
            throw InvalidDataException("reply '$target': must provide exactly one of 'result' or 'error'")
        }

        let frame = BuildReplyFrame(stored.Id, hasResult, if hasResult { matcher.Materialize(rawResult) } else { matcher.Materialize(rawError) })
        let _ = validator.ValidatePeerToClient(frame, stored.Method)
        stored.Replied = true
        if let source = transport as StreamPeerTransport {
            await source.WriteReplyAsync(stored.IdKey, frame, stored.RawId, token)
        } else {
            await transport.WriteFrameAsync(frame, token)
            let _ = inFlightClientIds.Remove(stored.IdKey)
        }
    }

    private async func HandleSendAsync(payload JsonElement, token CancellationToken) Task {
        let method = payload.GetProperty("method").GetString()!!
        let materializedParams = matcher.Materialize(payload.GetProperty("params"))
        let hasAlias = payload.TryGetProperty("as", out let aliasEl)
        var alias string? = nil
        var id int64 = 0
        if hasAlias {
            let aliasName = aliasEl.GetString()!!
            alias = aliasName
            if peerRequests.ContainsKey(aliasName) {
                throw InvalidDataException("send '$method': duplicate request alias '$aliasName'")
            }
            id = nextPeerRequestId
            nextPeerRequestId++
        }

        let frame = BuildSendFrame(method, materializedParams, hasAlias, id)
        let _ = validator.ValidatePeerToClient(frame, nil)
        if let aliasName = alias {
            let idEl = frame.GetProperty("id")
            let idKey = ApiSchemaValidator.RequestIdKey(idEl)
            peerRequests.Add(aliasName, StoredPeerRequest(idEl, idKey, method))
            pendingPeerRequestsById.Add(idKey, method)
        }
        await transport.WriteFrameAsync(frame, token)
    }

    private async func HandleExpectResponseAsync(payload JsonElement, token CancellationToken) Task {
        let target = payload.GetProperty("to").GetString()!!
        if !peerRequests.TryGetValue(target, out let stored) {
            throw InvalidDataException("expectResponse: unknown peer request '$target'")
        }
        if stored.Answered {
            throw InvalidDataException("expectResponse: peer request '$target' was already answered")
        }
        let hasExpectedResult = payload.TryGetProperty("result", out let expectedResult)
        let hasExpectedError = payload.TryGetProperty("error", out let expectedError)
        if hasExpectedResult == hasExpectedError {
            throw InvalidDataException("expectResponse '$target': must provide exactly one of 'result' or 'error'")
        }

        let (frame, kind, _) = await ReadValidatedClientFrameAsync("expectResponse '$target'", token)
        if kind != FrameKind.Response {
            throw InvalidDataException("expectResponse '$target': expected response, got $kind")
        }
        let actualKey = ApiSchemaValidator.RequestIdKey(frame.GetProperty("id"))
        if actualKey != stored.IdKey {
            throw InvalidDataException("expectResponse '$target': expected id ${stored.Id.GetRawText()}, got ${frame.GetProperty("id").GetRawText()}")
        }
        if hasExpectedResult {
            if !frame.TryGetProperty("result", out let actualResult) {
                throw InvalidDataException("expectResponse '$target': expected result, got error")
            }
            matcher.Match(expectedResult, actualResult)
        } else {
            if !frame.TryGetProperty("error", out let actualError) {
                throw InvalidDataException("expectResponse '$target': expected error, got result")
            }
            matcher.Match(expectedError, actualError)
        }
        stored.Answered = true
        let _ = pendingPeerRequestsById.Remove(stored.IdKey)
    }

    private async func HandleExpectCancelAsync(payload JsonElement, token CancellationToken) Task {
        let target = payload.GetProperty("to").GetString()!!
        if !clientRequests.TryGetValue(target, out let stored) {
            throw InvalidDataException("expectCancel: unknown stored request '$target'")
        }
        let (frame, kind, _) = await ReadValidatedClientFrameAsync("expectCancel '$target'", token)
        if kind != FrameKind.Notification || frame.GetProperty("method").GetString() != "$$/cancelRequest" {
            throw InvalidDataException("expectCancel '$target': expected '$$/cancelRequest' notification")
        }
        let actualId = frame.GetProperty("params").GetProperty("id")
        let expectedKey = ApiSchemaValidator.RequestIdKey(stored.Id)
        let actualKey = ApiSchemaValidator.RequestIdKey(actualId)
        if actualKey != expectedKey {
            throw InvalidDataException("expectCancel '$target': expected cancel for id ${stored.Id.GetRawText()}, got ${actualId.GetRawText()}")
        }
    }

    private func DurationMilliseconds(value JsonElement) int32 {
        if !ExactJsonNumber.TryGetNonNegativeInt32(value, out let ms) {
            throw InvalidDataException("duration must be a non-negative 32-bit integer")
        }
        return ms
    }

    private async func HandleWaitAsync(payload JsonElement, token CancellationToken) Task {
        let hasMs = payload.TryGetProperty("ms", out let msEl)
        let hasStep = payload.TryGetProperty("step", out let stepEl)
        if hasMs == hasStep {
            throw InvalidDataException("wait: must provide exactly one of 'ms' or 'step'")
        }
        if hasMs {
            let ms = DurationMilliseconds(msEl)
            if ms < 0 {
                throw InvalidDataException("wait: ms cannot be negative")
            }
            if ms > 0 {
                await Task.Delay(TimeSpan.FromMilliseconds(ms), clock, token)
            }
            return
        }
        let step = stepEl.GetString()!!
        guard let waiter = stepWaiter else {
            throw InvalidDataException("wait { step: '$step' } requires --state-file")
        }
        if transport.IsClosed() {
            await waiter.WaitForStepAsync(step, token)
            return
        }
        let disconnectToken = transport.GetDisconnectToken()
        using let linked = CancellationTokenSource.CreateLinkedTokenSource(token, disconnectToken)
        try {
            await waiter.WaitForStepAsync(step, linked.Token)
        } catch (OperationCanceledException) {
            if disconnectToken.IsCancellationRequested && !token.IsCancellationRequested {
                if let stream = transport as StreamPeerTransport {
                    stream.ThrowIfInputFailed()
                }
                throw InvalidDataException("peer input disconnected while waiting for step '$step'")
            }
            rethrow
        }
        if disconnectToken.IsCancellationRequested {
            if let stream = transport as StreamPeerTransport {
                stream.ThrowIfInputFailed()
            }
        }
    }

    private func ExtractFrameParams(frame JsonElement) JsonElement {
        if frame.TryGetProperty("params", out let actualParams) {
            return actualParams
        }
        return emptyObject
    }

    private func BuildReplyFrame(id JsonElement, isResult bool, payload JsonElement) JsonElement {
        using let stream = MemoryStream()
        using let writer = Utf8JsonWriter(stream, JsonWriterOptions{MaxDepth: PeerJson.MaxJsonDepth})
        writer.WriteStartObject()
        writer.WriteString("jsonrpc", "2.0")
        writer.WritePropertyName("id")
        id.WriteTo(writer)
        writer.WritePropertyName(if isResult { "result" } else { "error" })
        payload.WriteTo(writer)
        writer.WriteEndObject()
        writer.Flush()
        return PeerJson.ParseBytes(stream.ToArray())
    }

    private func BuildSendFrame(method string, parameters JsonElement, includeId bool, id int64) JsonElement {
        using let stream = MemoryStream()
        using let writer = Utf8JsonWriter(stream, JsonWriterOptions{MaxDepth: PeerJson.MaxJsonDepth})
        writer.WriteStartObject()
        writer.WriteString("jsonrpc", "2.0")
        if includeId {
            writer.WriteNumber("id", id)
        }
        writer.WriteString("method", method)
        writer.WritePropertyName("params")
        parameters.WriteTo(writer)
        writer.WriteEndObject()
        writer.Flush()
        return PeerJson.ParseBytes(stream.ToArray())
    }
}
