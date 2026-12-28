package Galaxy.Base.Network

import Galaxy.Base.Strings
import System
import System.Collections.Generic
import System.IO
import System.Text
import System.Text.Json

public enum SseEventKind { Data, Done, ApiError }
public enum SseEnd { Complete, NoChunks, MissingFinishReason, MissingToolCallId, UnverifiedClose, LineLimitExceeded, EventLimitExceeded }
public enum SseCloseNotify { Unknown, Received, Missing }
public data class SseEvent(Kind SseEventKind, Name string?, Data string)
public data class SseCompletion(Reason SseEnd, DoneSeen bool, CloseNotify SseCloseNotify) {
    public prop LimitFailureMessage string? -> switch Reason {
        case SseEnd.LineLimitExceeded: SseLimitException.FormatReason(SseLimit.Line)
        case SseEnd.EventLimitExceeded: SseLimitException.FormatReason(SseLimit.Event)
        default: nil
    }
}
public enum SseLimit { Line, Event }
public sealed class SseLimitException(limit SseLimit, completedFrames IReadOnlyList[SseEvent])
    : IOException(SseLimitException.FormatReason(limit)) {
    public let Limit SseLimit = limit
    public let CompletedFrames IReadOnlyList[SseEvent] = completedFrames

    shared {
        internal func FormatReason(limit SseLimit) string ->
            InterfaceStrings.Format(if limit == SseLimit.Line { StringKeys.S06_090 } else { StringKeys.S06_091 })
    }
}

public sealed class SseParser : IDisposable {
    public const DefaultLineBytes int32 = 1_048_576
    public const DefaultEventBytes int32 = 4_194_304
    private let line MemoryStream = MemoryStream()
    private let data StringBuilder = StringBuilder()
    private let maxLineBytes int32
    private let maxEventBytes int32
    private let raw StringBuilder = StringBuilder()
    private var dataBytes int32
    private var rawBytes int32
    private var rawDepth int32
    private var quoted bool
    private var escaped bool
    private var name string?
    private var first bool = true
    private var afterCr bool
    private var hasData bool
    private var sawChunk bool
    private var stopped bool
    private var done bool
    private var limitFailure SseLimit?

    public prop IsStopped bool -> stopped
    internal prop HasPendingFrame bool -> line.Length != 0 || hasData || name != nil || raw.Length != 0

    public convenience init() { init(DefaultLineBytes, DefaultEventBytes) }

    internal init(maxLineBytes int32, maxEventBytes int32) {
        ArgumentOutOfRangeException.ThrowIfNegativeOrZero(maxLineBytes)
        ArgumentOutOfRangeException.ThrowIfNegativeOrZero(maxEventBytes)
        this.maxLineBytes = maxLineBytes
        this.maxEventBytes = maxEventBytes
    }

    public func Push(bytes ReadOnlySpan[uint8]) IReadOnlyList[SseEvent] {
        let events = List[SseEvent]()
        try { ReadChunk(bytes, events) }
        catch (error SseLimitException) {
            if events.Count == 0 { rethrow }
            throw SseLimitException(error.Limit, events.AsReadOnly())
        }
        return events
    }

    private func ReadChunk(bytes ReadOnlySpan[uint8], events List[SseEvent]) {
        for i in 0 ... bytes.Length {
            if stopped { break }
            let value = bytes[i]
            if afterCr {
                afterCr = false
                if value == 10 { continue }
            }
            if value == 10 || value == 13 {
                afterCr = value == 13
                let text = Encoding.UTF8.GetString(line.GetBuffer(), 0, int32(line.Length))
                line.SetLength(0)
                ReadLine(if first && text.StartsWith("\ufeff", StringComparison.Ordinal) { text.Substring(1) } else { text }, events)
                first = false
            } else {
                if line.Length == maxLineBytes { FailLimit(SseLimit.Line) }
                line.WriteByte(value)
            }
        }
    }

    public func EndInput() SseEvent? {
        if stopped || line.Length == 0 { return nil }
        // A line at the limit is valid only if a line ending follows, possibly in the next chunk.
        if line.Length == maxLineBytes { FailLimit(SseLimit.Line) }
        let text = Encoding.UTF8.GetString(line.GetBuffer(), 0, int32(line.Length))
        let tail = if first && text.StartsWith("\ufeff", StringComparison.Ordinal) { text.Substring(1) } else { text }
        let events = List[SseEvent]()
        if !hasData && name == nil && (raw.Length != 0 || StartsJson(tail)) { ReadRawLine(tail, events) }
        stopped = true
        return if events.Count == 0 { nil } else { events[0] }
    }

    // Wire reducers supply their own semantic evidence (finish reasons and assembled tool ids).
    public func Complete(finalizable bool, missingToolCallId bool = false, responses bool = false,
                         terminalSeen bool = false, closeNotify SseCloseNotify = SseCloseNotify.Unknown) SseCompletion {
        stopped = true
        let reason = if limitFailure == SseLimit.Line { SseEnd.LineLimitExceeded }
            else if limitFailure == SseLimit.Event { SseEnd.EventLimitExceeded }
            else if !sawChunk { SseEnd.NoChunks }
            else if missingToolCallId { SseEnd.MissingToolCallId }
            else if !finalizable { SseEnd.MissingFinishReason }
            else if responses && !terminalSeen && closeNotify != SseCloseNotify.Received { SseEnd.UnverifiedClose }
            else { SseEnd.Complete }
        return SseCompletion(reason, done, closeNotify)
    }

    private func ReadLine(text string, events List[SseEvent]) {
        if !hasData && name == nil && (StartsJson(text) || (raw.Length != 0 && !IsSseField(text))) {
            ReadRawLine(text, events)
            return
        }
        ResetRaw()
        if text.Length == 0 {
            if hasData { Emit(data.ToString(), events) }
            name = nil
            let _ = data.Clear()
            dataBytes = 0
            hasData = false
            return
        }
        if text[0] == ':' { return }
        let separator = text.IndexOf(':')
        let field = if separator < 0 { text } else { text.Substring(0, separator) }
        var start = if separator < 0 { text.Length } else { separator + 1 }
        if start < text.Length && text[start] == ' ' { start++ }
        if field == "event" { name = text.Substring(start) }
        if field == "data" {
            let size = Encoding.UTF8.GetByteCount(text.AsSpan(start))
            dataBytes = CheckEventSize(dataBytes, size, hasData)
            if hasData { let _ = data.Append('\n') }
            let _ = data.Append(text, start, text.Length - start)
            hasData = true
        }
    }

    private func ReadRawLine(text string, events List[SseEvent]) {
        let continued = raw.Length != 0
        rawBytes = CheckEventSize(rawBytes, Encoding.UTF8.GetByteCount(text), continued)
        if continued { let _ = raw.Append('\n') }
        let _ = raw.Append(text)
        // Find the object boundary without reparsing the growing diagnostic on each line.
        for i in 0 ... text.Length {
            let ch = text[i]
            if quoted {
                if escaped { escaped = false }
                else if ch == '\\' { escaped = true }
                else if ch == '"' { quoted = false }
            } else if ch == '"' { quoted = true }
            else if ch == '{' || ch == '[' { rawDepth++ }
            else if ch == '}' || ch == ']' {
                rawDepth--
                if rawDepth <= 0 {
                    let payload = raw.ToString()
                    ResetRaw()
                    if IsError(payload, nil) {
                        stopped = true
                        events.Add(SseEvent(SseEventKind.ApiError, nil, payload))
                    }
                    return
                }
            }
        }
    }

    private func ResetRaw() {
        let _ = raw.Clear()
        rawBytes = 0
        rawDepth = 0
        quoted = false
        escaped = false
    }

    private func CheckEventSize(existing int32, added int32, join bool) int32 {
        let total = int64(existing) + added + (if join { 1 } else { 0 })
        if total >= maxEventBytes { FailLimit(SseLimit.Event) }
        return int32(total)
    }

    private func FailLimit(limit SseLimit) {
        limitFailure = limit
        stopped = true
        throw SseLimitException(limit, Array.Empty[SseEvent]())
    }

    private func StartsJson(text string) bool -> text.TrimStart().StartsWith("{", StringComparison.Ordinal)

    private func IsSseField(text string) bool ->
        text == "data" || text == "event" ||
        text.StartsWith("data:", StringComparison.Ordinal) || text.StartsWith("event:", StringComparison.Ordinal) ||
        text.StartsWith(":", StringComparison.Ordinal)

    private func Emit(payload string, events List[SseEvent]) {
        if payload.StartsWith("[DONE]", StringComparison.Ordinal) {
            done = true
            stopped = true
            events.Add(SseEvent(SseEventKind.Done, name, payload))
        } else if IsError(payload, name) {
            stopped = true
            events.Add(SseEvent(SseEventKind.ApiError, name, payload))
        } else {
            sawChunk = true
            events.Add(SseEvent(SseEventKind.Data, name, payload))
        }
    }

    private func IsError(payload string, eventName string?) bool {
        if eventName == "error" || eventName == "response.failed" { return true }
        if !payload.TrimStart().StartsWith("{", StringComparison.Ordinal) { return false }
        try {
            using let json = JsonDocument.Parse(payload)
            return json.RootElement.TryGetProperty("error", out let error) && error.ValueKind != JsonValueKind.Null
        } catch (JsonException) { return false }
    }

    public func Dispose() -> line.Dispose()
}
