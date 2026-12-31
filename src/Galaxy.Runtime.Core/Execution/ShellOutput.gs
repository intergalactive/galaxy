package Galaxy.Runtime.Core

import Galaxy.Base.Redaction
import Galaxy.Base.Strings
import Galaxy.Contracts
import Galaxy.Runtime.Core.Events
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.IO
import System.Text
import System.Threading
import System.Threading.Channels
import System.Threading.Tasks

internal enum ShellStream { Stdout, Stderr }

// One live `tool.shell_output` chunk; Sequence is 0-based across both streams of one execution.
internal data class ShellOutputChunk(ShellId string, ExecutionId int64, Text string, Sequence int64, Stream ShellStream) {
    internal func ToEvent(toolCallId string) ToolShellOutputEventBuilder ->
        ToolShellOutputEventBuilder(toolCallId, Text, Sequence)
            .WithStream(if Stream == ShellStream.Stderr { "stderr" } else { "stdout" })
}

// Each stream retains possible secret prefixes across line and size boundaries. The merged
// buffer and log have a separate pass because concatenation can form a new match.
// Live chunks are delivered in sequence under the capture lock, so a sink must not block.
internal sealed class ShellOutputCapture {
    internal const MaxLine int32 = 65536
    internal const TailLength int32 = 1024
    private const RecentLines int32 = 10
    private const RecentLineLength int32 = 4096

    private let gate object = Object()
    private let decoders []ShellLineDecoder
    private let carries []ShellRedactionCarry? = [2]ShellRedactionCarry?
    private let mergedCarry ShellRedactionCarry?
    private let heldLines []StringBuilder = []StringBuilder{StringBuilder(), StringBuilder()}
    private let recentBodies []StringBuilder = []StringBuilder{StringBuilder(), StringBuilder()}
    private let matchBodies []StringBuilder = []StringBuilder{StringBuilder(), StringBuilder()}
    private let matchBytes []int32 = [2]int32
    private let matchContinued []bool = [2]bool
    private let merged StringBuilder = StringBuilder()
    private let recent Queue[string] = Queue[string](RecentLines)
    private let pendingLines List[string] = List[string]()
    private var lineOffset int64
    private var readLength int32
    private var changed TaskCompletionSource = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
    private var outputChanged TaskCompletionSource?
    private let shellId string
    private let executionId int64
    private let redaction RedactionFilter?
    private let sink Action[ShellOutputChunk]?
    private var log TextWriter?
    private var nextSequence int64
    private var closed bool
    private var wasTruncated bool
    private var activity Action? = nil

    internal init(shellId string, executionId int64, redaction RedactionFilter?, sink Action[ShellOutputChunk]?,
                  log TextWriter?) {
        this.shellId = shellId
        this.executionId = executionId
        this.redaction = redaction
        mergedCarry = if redaction == nil { nil } else { ShellRedactionCarry(redaction) }
        this.sink = sink
        this.log = log
        decoders = []ShellLineDecoder{ShellLineDecoder(ShellStream.Stdout), ShellLineDecoder(ShellStream.Stderr)}
    }

    // Invoked on every read that returned bytes, outside the capture lock.
    internal prop Activity Action? {
        get -> Volatile.Read(in activity)
        set -> Volatile.Write(ref activity, value)
    }

    internal func Write(stream ShellStream, bytes []uint8, count int32) {
        Activity?.Invoke()
        lock gate {
            if closed { return }
            decoders[int32(stream)].Feed(bytes, count, false, (text, line) -> Commit(stream, text, line))
        }
    }

    internal func Complete(stream ShellStream) {
        lock gate {
            if closed { return }
            decoders[int32(stream)].Feed(Array.Empty[uint8](), 0, true, (text, line) -> Commit(stream, text, line))
            FinishCarry(stream)
        }
    }

    internal func AttachLog(writer TextWriter) {
        lock gate {
            if closed || log != nil {
                writer.Dispose()
                return
            }
            log = writer
        }
    }

    // Commits held partial lines and ignores later reads.
    internal func Close(truncated bool = false) {
        lock gate {
            if closed { return }
            for decoder in decoders {
                decoder.Feed(Array.Empty[uint8](), 0, true, (text, line) -> Commit(decoder.Stream, text, line))
                FinishCarry(decoder.Stream, truncated)
            }
            if let carry = mergedCarry { AppendMerged(carry.Finish(truncated)) }
            wasTruncated = truncated
            closed = true
            if let writer = log {
                log = nil
                try { writer.Dispose() } catch (IOException) { }
            }
        }
    }

    internal prop Output string { get { lock gate { return merged.ToString() } } }

    internal prop Tail string {
        get {
            lock gate {
                let start = Math.Max(0, merged.Length - TailLength)
                return merged.ToString(start, merged.Length - start)
            }
        }
    }

    internal prop Recent ImmutableArray[string] { get { lock gate { return ImmutableArray.CreateRange(recent) } } }

    internal prop HasUnread bool { get { lock gate { return readLength != merged.Length } } }
    internal prop Truncated bool { get { lock gate { return wasTruncated } } }

    internal func UnreadOrChanged() Task {
        lock gate {
            if readLength != merged.Length { return Task.CompletedTask }
            let pending = outputChanged ?? TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
            outputChanged = pending
            return pending.Task
        }
    }

    internal func Acknowledge() string {
        lock gate {
            readLength = merged.Length
            lineOffset += pendingLines.Count
            pendingLines.Clear()
            return merged.ToString()
        }
    }

    internal func NextLine(cursor int64) (int64, string?, Task) {
        lock gate {
            let index = Math.Max(cursor, lineOffset)
            let relative = index - lineOffset
            if relative < pendingLines.Count { return (index + 1, pendingLines[int32(relative)], changed.Task) }
            return (index, nil, changed.Task)
        }
    }

    private func Commit(stream ShellStream, text string, line bool) {
        let index = int32(stream)
        guard let filter = redaction else {
            Deliver(stream, text)
            return
        }
        let carry = carries[index] ?? ShellRedactionCarry(filter)
        carries[index] = carry
        let safe = carry.Write(text)
        let max = if line { safe.LastIndexOf('\n') + 1 } else { safe.Length }
        let held = heldLines[index]
        if max > 0 {
            let _ = held.Append(safe, 0, max)
            Deliver(stream, held.ToString())
            let _ = held.Clear()
        }
        let _ = held.Append(safe, max, safe.Length - max)
    }

    private func FinishCarry(stream ShellStream, truncated bool = false) {
        if let carry = carries[int32(stream)] {
            carries[int32(stream)] = nil
            let held = heldLines[int32(stream)]
            let _ = held.Append(carry.Finish(truncated))
            Deliver(stream, held.ToString())
            let _ = held.Clear()
        }
        let body = matchBodies[int32(stream)]
        if body.Length > 0 { CommitMatchLine(body) }
        if recentBodies[int32(stream)].Length > 0 { RememberLine(recentBodies[int32(stream)]) }
    }

    private func CommitMatchLine(body StringBuilder) {
        pendingLines.Add(body.ToString())
        let _ = body.Clear()
        let previous = changed
        changed = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        previous.SetResult()
    }

    private func RememberLine(body StringBuilder) {
        if recent.Count == RecentLines { let _ = recent.Dequeue() }
        recent.Enqueue(body.ToString())
        let _ = body.Clear()
    }

    private func Deliver(stream ShellStream, safe string) {
        if safe.Length == 0 { return }
        AppendMerged(mergedCarry?.Write(safe) ?? safe)
        let index = int32(stream)
        let body = recentBodies[index]
        let candidate = matchBodies[index]
        var candidateBytes = matchBytes[index]
        var offsetInLine = 0
        while offsetInLine < safe.Length {
            let ch = safe[offsetInLine]
            if ch == '\n' {
                if candidate.Length != 0 || !matchContinued[index] { CommitMatchLine(candidate) }
                matchContinued[index] = false
                candidateBytes = 0
                offsetInLine++
                continue
            }
            let width = if char.IsHighSurrogate(ch) && offsetInLine + 1 < safe.Length &&
                char.IsLowSurrogate(safe[offsetInLine + 1]) { 2 } else { 1 }
            let bytes = Utf8Width(ch, width)
            if candidateBytes + bytes > MaxLine {
                CommitMatchLine(candidate)
                candidateBytes = 0
            }
            let _ = candidate.Append(safe, offsetInLine, width)
            candidateBytes += bytes
            offsetInLine += width
            if candidateBytes == MaxLine {
                CommitMatchLine(candidate)
                matchContinued[index] = true
                candidateBytes = 0
            }
        }
        matchBytes[index] = candidateBytes
        for ch in safe {
            if ch == '\n' { RememberLine(body) }
            else if body.Length < RecentLineLength { let _ = body.Append(ch) }
        }
        var start = 0
        var offset = 0
        var size = 0
        while offset < safe.Length {
            let ch = safe[offset]
            let width = if char.IsHighSurrogate(ch) && offset + 1 < safe.Length &&
                char.IsLowSurrogate(safe[offset + 1]) { 2 } else { 1 }
            let bytes = Utf8Width(ch, width)
            if size + bytes > MaxLine {
                Publish(stream, safe.Substring(start, offset - start))
                start = offset
                size = 0
            }
            offset += width
            size += bytes
            if ch == '\n' {
                Publish(stream, safe.Substring(start, offset - start))
                start = offset
                size = 0
            }
        }
        if start < safe.Length { Publish(stream, safe.Substring(start)) }
    }

    private func AppendMerged(safe string) {
        if safe.Length == 0 { return }
        let _ = merged.Append(safe)
        if let pending = outputChanged {
            outputChanged = nil
            pending.SetResult()
        }
        if let writer = log {
            try { writer.Write(safe) }
            catch (IOException) {
                log = nil
                try { writer.Dispose() } catch (IOException) { }
            }
        }
    }

    private func Publish(stream ShellStream, text string) {
        let chunk = ShellOutputChunk(shellId, executionId, text, nextSequence, stream)
        nextSequence += 1
        sink?.Invoke(chunk)
    }

    shared {
        internal func Utf8Width(ch char, width int32) int32 ->
            if width == 2 { 4 } else if ch <= '\u007F' { 1 } else if ch <= '\u07FF' { 2 } else { 3 }
    }
}

// Keeps the streaming matcher alive across size commits and line endings.
internal sealed class ShellRedactionCarry {
    private let output StringWriter = StringWriter()
    private let redactor StreamingRedactor

    internal init(filter RedactionFilter) {
        redactor = filter.CreateShellStream(output)
    }

    internal func Write(text string) string {
        redactor.Write(text)
        if text.EndsWith('\n') { redactor.DrainShellLine() }
        return Take()
    }

    internal func Finish(truncated bool) string {
        if truncated { redactor.DiscardPending() }
        else { redactor.Complete() }
        return Take()
    }

    private func Take() string {
        let buffer = output.GetStringBuilder()
        let text = buffer.ToString()
        let _ = buffer.Clear()
        return text
    }
}

// Publishes one execution's chunks as ephemeral `tool.shell_output` events, one at a time in sequence
// order. Post never blocks, so it can run under the capture lock; a failed publication stops the rest.
internal sealed class ShellOutputPublisher {
    private let queue Channel[ShellOutputChunk] = Channel.CreateUnbounded[ShellOutputChunk]()
    private let toolCallId string
    private let agentId string?
    private let publish Func[EventEmission, Task]
    private let warn Action[string]?
    private let pump Task

    internal init(toolCallId string, agentId string?, publish Func[EventEmission, Task], warn Action[string]?) {
        this.toolCallId = toolCallId
        this.agentId = agentId
        this.publish = publish
        this.warn = warn
        pump = PumpAsync()
    }

    internal func Post(chunk ShellOutputChunk) { let _ = queue.Writer.TryWrite(chunk) }

    // Completes after every posted chunk was published or dropped; never faults.
    internal func CompleteAsync() Task {
        let _ = queue.Writer.TryComplete()
        return pump
    }

    private async func PumpAsync() Task {
        var failed = false
        while await queue.Reader.WaitToReadAsync().ConfigureAwait(false) {
            while queue.Reader.TryRead(out let chunk) {
                if failed { continue }
                try {
                    let builder = chunk.ToEvent(toolCallId)
                    await publish(EventEmission(builder.EventType, builder.BuildRawData(), true, agentId)).ConfigureAwait(false)
                } catch (Exception) {
                    failed = true
                    try { warn?.Invoke(ShellDiagnosticStrings.PublicationFailed) } catch (Exception) { }
                }
            }
        }
    }
}

// Streaming UTF-8 decoding, ANSI stripping and line commits for one stream.
internal sealed class ShellLineDecoder(stream ShellStream) {
    private enum Escape { None, Start, Intermediate, Control, Text, TextEscape }
    private const MaxEscapeText int32 = 4096

    internal let Stream ShellStream = stream
    private let decoder Decoder = UTF8Encoding(false).GetDecoder()
    private let line StringBuilder = StringBuilder()
    private var chars []char = [1024]char
    private var escape Escape = Escape.None
    private var escapeLength int32
    private var afterCarriageReturn bool
    private var lineBytes int32
    private var high char?

    // commit(text, line): line is false only for a forced commit of a partial line at MaxLine.
    internal func Feed(bytes []uint8, count int32, flush bool, commit Action[string, bool]) {
        let needed = decoder.GetCharCount(bytes, 0, count, flush)
        if needed > chars.Length { chars = [Math.Max(needed, chars.Length * 2)]char }
        let decoded = decoder.GetChars(bytes, 0, count, chars, 0, flush)
        var i = 0
        while i < decoded {
            if Accept(chars[i], commit) { i++ }
        }
        if flush {
            escape = Escape.None
            afterCarriageReturn = false
            if line.Length > 0 { Emit(commit, false, true) }
        }
    }

    // Returns false when the character must be read again in the normal state.
    private func Accept(ch char, commit Action[string, bool]) bool {
        switch escape {
            case Escape.Start {
                if ch < ' ' || ch > '~' {
                    escape = Escape.None
                    return false
                }
                escape = if ch == '[' { Escape.Control }
                    else if ch == ']' || ch == 'P' || ch == 'X' || ch == '^' || ch == '_' { Escape.Text }
                    else if ch >= ' ' && ch <= '/' { Escape.Intermediate }
                    else { Escape.None }
                escapeLength = 0
                return true
            }
            case Escape.Intermediate {
                if ch >= ' ' && ch <= '/' { return true }
                escape = Escape.None
                return ch >= ' ' && ch <= '~'
            }
            case Escape.Control {
                if ch >= '@' && ch <= '~' {
                    escape = Escape.None
                    return true
                }
                if ch >= ' ' && ch <= '?' { return true }
                escape = Escape.None
                return false
            }
            case Escape.Text {
                escapeLength += 1
                if ch == '\u0007' || escapeLength > MaxEscapeText { escape = Escape.None }
                else if ch == '\u001B' { escape = Escape.TextEscape }
                return true
            }
            case Escape.TextEscape {
                if ch == '\\' {
                    escape = Escape.None
                    return true
                }
                escape = Escape.Start
                return Accept(ch, commit)
            }
            default { }
        }
        if ch == '\u001B' {
            escape = Escape.Start
            return true
        }
        if ch == '\u009B' {
            escape = Escape.Control
            return true
        }
        if afterCarriageReturn {
            afterCarriageReturn = false
            if ch == '\n' { return true }
        }
        if ch == '\n' || ch == '\r' {
            afterCarriageReturn = ch == '\r'
            Emit(commit, true, true)
            return true
        }
        if let lead = high {
            high = nil
            Append(lead, ch, commit)
        } else if char.IsHighSurrogate(ch) {
            high = ch
        } else if !char.IsLowSurrogate(ch) {
            Append(ch, nil, commit)
        }
        return true
    }

    private func Append(ch char, trail char?, commit Action[string, bool]) {
        let bytes = ShellOutputCapture.Utf8Width(ch, if trail == nil { 1 } else { 2 })
        if lineBytes + bytes > ShellOutputCapture.MaxLine { Emit(commit, false, false) }
        let _ = line.Append(ch)
        if let low = trail { let _ = line.Append(low) }
        lineBytes += bytes
        if lineBytes == ShellOutputCapture.MaxLine { Emit(commit, false, false) }
    }

    private func Emit(commit Action[string, bool], terminated bool, recent bool) {
        let text = if terminated { line.ToString() + "\n" } else { line.ToString() }
        let _ = line.Clear()
        lineBytes = 0
        commit(text, recent)
    }
}
