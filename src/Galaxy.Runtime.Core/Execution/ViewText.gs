package Galaxy.Runtime.Core

import Galaxy.Base.Strings
import Galaxy.Runtime.Core.Prompts
import System
import System.IO
import System.Text
import System.Threading
import System.Threading.Tasks

internal data class ViewRange(Start int32, End int32)
internal data class ViewTextResult(Text string, Notice string?, MissingLineCount int32? = nil, ExceededSize int64? = nil)

internal shared class ViewText {
    internal async func ReadAsync(input Stream, prefix []uint8, selection ViewRange, budget int32, hardLimit int32,
                                 token CancellationToken) Task[ViewTextResult] {
        let chunk = GC.AllocateUninitializedArray[uint8](64 * 1024)
        using let output = MemoryStream()
        var line = 1
        var lines = 0
        var lineStart = 0
        var cutLine = 0
        var cutBytes = 0
        var next = 0
        var observed = 0L
        var count = prefix.Length
        var bytes = prefix
        var done = false
        for {
            observed += count
            if observed > hardLimit { return ViewTextResult("", nil, ExceededSize: observed) }
            for i in 0 ... count {
                let value = bytes[i]
                lines = line
                if line > selection.End {
                    done = true
                    break
                }
                if line >= selection.Start {
                    if cutLine != 0 {
                        if line > cutLine {
                            next = line
                            done = true
                            break
                        }
                    } else if output.Length == budget {
                        if int32(output.Length) == lineStart {
                            next = line
                            done = true
                            break
                        }
                        if value != 10 {
                            cutLine = line
                            cutBytes = int32(output.Length) - lineStart
                        }
                    } else {
                        output.WriteByte(value)
                    }
                }
                if value == 10 {
                    line++
                    lineStart = int32(output.Length)
                }
            }
            if done { break }
            let reading = input.ReadAsync(chunk.AsMemory(), token)
            count = await reading.ConfigureAwait(false)
            if count == 0 { break }
            bytes = chunk
        }
        if selection.Start > Math.Max(lines, 1) { return ViewTextResult("", nil, Math.Max(lines, 1)) }
        let rendered = output.GetBuffer()
        var length = int32(output.Length)
        if cutLine != 0 {
            let safeLength = CompleteUtf8Prefix(rendered, length)
            cutBytes -= length - safeLength
            length = safeLength
        }
        // Preserve CRLF in interior lines, but strip CR from the final displayed line.
        var text = Encoding.UTF8.GetString(rendered, 0, length)
        if text.EndsWith("\r\n", StringComparison.Ordinal) { text = text.Substring(0, text.Length - 2) + "\n" }
        else if text.EndsWith('\r') { text = text.Substring(0, text.Length - 1) }
        if cutLine == 0 && next == 0 { return ViewTextResult(text, nil) }
        if cutLine == 1 && lines == 1 {
            return ViewTextResult(text, InterfaceStrings.Format("S08-038"))
        }
        let cut = if cutLine != 0 { InterfaceStrings.Format("SX-022", []StringSlot{
            ViewTool.Number("k", cutLine), ViewTool.Number("b", cutBytes)
        }) } else { "" }
        let continuation = if next != 0 { InterfaceStrings.Format("SX-021", []StringSlot{
            ViewTool.Number("next", next), ViewTool.Number("n", Math.Max(next, lines))
        }) } else { "" }
        let body = if cut.Length != 0 && continuation.Length != 0 { cut + " " + continuation } else { cut + continuation }
        return ViewTextResult(text, ModelVisibleTags.ViewTruncation(body))
    }

    private func CompleteUtf8Prefix(bytes []uint8, length int32) int32 {
        if length == 0 { return 0 }
        var start = length - 1
        while start > 0 && length - start < 4 && (bytes[start] & 0xC0) == 0x80 { start-- }
        let lead = bytes[start]
        let expected = if lead >= 0xF0 && lead <= 0xF4 { 4 } else if lead >= 0xE0 && lead <= 0xEF { 3 }
            else if lead >= 0xC2 && lead <= 0xDF { 2 } else { 1 }
        return if length - start < expected { start } else { length }
    }
}
