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
    internal let Method string
    internal var Replied bool = false

    internal init(id JsonElement, method string) {
        Id = id.Clone()
        Method = method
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

public class PeerEngine {
    private let validator ApiSchemaValidator
    private let transport IPeerTransport
    private let stepWaiter IStepWaiter?
    private let clock TimeProvider
    private let waitForEof bool
    private let matcher PatternMatcher = PatternMatcher()
    private let clientRequests Dictionary[string, StoredClientRequest] = Dictionary[string, StoredClientRequest](StringComparer.Ordinal)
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
        var index = 0
        for entry in script.EnumerateArray() {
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
                    await transport.WriteStdoutLineAsync(payload.GetProperty("text").GetString()!!, token)
                }
                case "closeTransport" {
                    await transport.CloseTransportAsync(token)
                }
                case "exit" {
                    let code = payload.GetProperty("code").GetInt32()
                    return PeerRunOutcome(code, true)
                }
                case "quiet" {
                    let ms = payload.GetProperty("ms").GetInt32()
                    await transport.CheckQuietAsync(TimeSpan.FromMilliseconds(ms), clock, token)
                }
                default {
                    throw InvalidDataException("PeerScript entry #$index has unknown kind '$kind'")
                }
            }
            index++
        }

        if waitForEof && !transport.IsClosed() {
            let trailing = await transport.ReadFrameAsync(token)
            if trailing.ValueKind != JsonValueKind.Undefined {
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

    private async func ReadValidatedClientFrameAsync(context string, token CancellationToken) Task[(JsonElement, FrameKind)] {
        let frame = await transport.ReadFrameAsync(token)
        if frame.ValueKind == JsonValueKind.Undefined {
            throw EndOfStreamException("unexpected EOF while waiting for $context")
        }
        let kind = validator.ValidateClientToPeer(frame, pendingPeerRequestsById)
        return (frame, kind)
    }

    private async func HandleExpectAsync(payload JsonElement, token CancellationToken) Task {
        let expectedMethod = payload.GetProperty("method").GetString()!!
        let (frame, kind) = await ReadValidatedClientFrameAsync("expect '$expectedMethod'", token)
        if kind != FrameKind.Request && kind != FrameKind.Notification {
            throw InvalidDataException("expect '$expectedMethod': expected request or notification, got response")
        }
        MatchExpect(payload, frame, kind)
    }

    private func MatchExpect(payload JsonElement, frame JsonElement, kind FrameKind) {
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
            let actualParams = ExtractFrameParams(frame, expectedParams)
            matcher.Match(expectedParams, actualParams)
        }
        if payload.TryGetProperty("as", out let aliasEl2) {
            let alias = aliasEl2.GetString()!!
            clientRequests.Add(alias, StoredClientRequest(frame.GetProperty("id"), actualMethod))
        }
    }

    private async func HandleAnyOrderAsync(payload JsonElement, token CancellationToken) Task {
        if payload.ValueKind != JsonValueKind.Array || payload.GetArrayLength() == 0 {
            throw InvalidDataException("anyOrder requires a non-empty array of expect entries")
        }
        let remaining = List[JsonElement]()
        for item in payload.EnumerateArray() {
            if item.ValueKind != JsonValueKind.Object || !item.TryGetProperty("expect", out let expectEntry) {
                throw InvalidDataException("anyOrder items must be expect entries")
            }
            remaining.Add(expectEntry)
        }
        while remaining.Count > 0 {
            let (frame, kind) = await ReadValidatedClientFrameAsync("anyOrder (${remaining.Count} remaining)", token)
            if kind != FrameKind.Request && kind != FrameKind.Notification {
                throw InvalidDataException("anyOrder: expected request or notification, got response")
            }
            let actualMethod = frame.GetProperty("method").GetString()!!
            var matchedIndex = -1
            let reasons = List[string]()
            for i in 0 ... remaining.Count {
                let candidate = remaining[i]
                let expectedMethod = candidate.GetProperty("method").GetString()!!
                if expectedMethod != actualMethod {
                    continue
                }
                if candidate.TryGetProperty("as", out let aliasEl) {
                    let alias = aliasEl.GetString()!!
                    if kind != FrameKind.Request {
                        reasons.Add("'$expectedMethod' (as '$alias') requires a request id")
                        continue
                    }
                    if clientRequests.ContainsKey(alias) {
                        reasons.Add("duplicate request alias '$alias'")
                        continue
                    }
                }
                var matched = true
                if candidate.TryGetProperty("params", out let expectedParams) {
                    try {
                        matcher.Match(expectedParams, ExtractFrameParams(frame, expectedParams))
                    } catch (e InvalidDataException) {
                        matched = false
                        reasons.Add(e.Message)
                    }
                }
                if matched {
                    if candidate.TryGetProperty("as", out let aliasEl2) {
                        clientRequests.Add(aliasEl2.GetString()!!, StoredClientRequest(frame.GetProperty("id"), actualMethod))
                    }
                    matchedIndex = i
                    break
                }
            }
            if matchedIndex < 0 {
                let expected = string.Join(", ", remaining.Select(x -> x.GetProperty("method").GetString()!!))
                let detail = if reasons.Count > 0 { " (" + string.Join("; ", reasons) + ")" } else { "" }
                throw InvalidDataException("anyOrder: received unexpected '$actualMethod'; still expecting [$expected]$detail")
            }
            remaining.RemoveAt(matchedIndex)
        }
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
        await transport.WriteFrameAsync(frame, token)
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

        let (frame, kind) = await ReadValidatedClientFrameAsync("expectResponse '$target'", token)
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
        let (frame, kind) = await ReadValidatedClientFrameAsync("expectCancel '$target'", token)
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

    private async func HandleWaitAsync(payload JsonElement, token CancellationToken) Task {
        let hasMs = payload.TryGetProperty("ms", out let msEl)
        let hasStep = payload.TryGetProperty("step", out let stepEl)
        if hasMs == hasStep {
            throw InvalidDataException("wait: must provide exactly one of 'ms' or 'step'")
        }
        if hasMs {
            let ms = msEl.GetInt32()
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
        await waiter.WaitForStepAsync(step, token)
    }

    private func ExtractFrameParams(frame JsonElement, expectedParams JsonElement) JsonElement {
        if frame.TryGetProperty("params", out let actualParams) {
            if actualParams.ValueKind == JsonValueKind.Null && expectedParams.ValueKind != JsonValueKind.Null {
                return emptyObject
            }
            return actualParams
        }
        if expectedParams.ValueKind == JsonValueKind.Null {
            return PeerJson.Parse("null")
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
