package Galaxy.Runtime

import Galaxy.Base.IO
import Galaxy.Base.Strings
import System
import System.Buffers
import System.Collections.Generic
import System.IO
import System.Text

internal data struct FileTextChange(Start int32, Length int32, Replacement string)
internal data struct InvalidFileTextSpan(TextOffset int32, ByteOffset int32, ByteLength int32)

internal sealed class FileEffectText {
    internal let Text string
    internal let InvalidSpans IReadOnlyList[InvalidFileTextSpan]
    private let bytes []uint8
    private let offsets List[int32]

    internal init(input []uint8) {
        bytes = input
        let text = StringBuilder()
        offsets = List[int32]()
        let invalid = List[InvalidFileTextSpan]()
        var byteOffset = 0
        while byteOffset < bytes.Length {
            let status = Rune.DecodeFromUtf8(bytes.AsSpan(byteOffset), out let rune, out let consumed)
            if status != OperationStatus.Done {
                invalid.Add(InvalidFileTextSpan(text.Length, byteOffset, consumed))
            }
            offsets.Add(byteOffset)
            if rune.IsBmp {
                let _ = text.Append(char(rune.Value))
            } else {
                // The boundary inside a surrogate pair is not a valid edit offset.
                offsets.Add(-1)
                let _ = text.Append(rune.ToString())
            }
            byteOffset += consumed
        }
        offsets.Add(byteOffset)
        Text = text.ToString()
        InvalidSpans = invalid.AsReadOnly()
    }

    internal func Apply(changes IReadOnlyList[FileTextChange], ending string) []uint8 {
        using let output = MemoryStream()
        // The BOM is exposed as a character, but retained as file metadata during rewrites.
        let bomLength = Text.Length > 0 && Text[0] == '\ufeff' ? 3 : 0
        output.Write(bytes, 0, bomLength)
        var cursor = bomLength
        var textEnd = 0
        for change in changes {
            if change.Start < 0 || change.Length < 0 || change.Start > Text.Length - change.Length {
                throw ArgumentOutOfRangeException(nameof(changes))
            }
            let start = Math.Max(bomLength, Offset(change.Start))
            let end = Math.Max(bomLength, Offset(change.Start + change.Length))
            if change.Start < textEnd { throw ArgumentException("File edits must be ordered and nonoverlapping.", nameof(changes)) }
            CopyUnchanged(output, cursor, start - cursor)
            let replacement = change.Replacement
            let startCharacter = if bomLength > 0 && change.Start == 0 &&
                replacement.StartsWith('\ufeff') { 1 } else { 0 }
            if (int64(replacement.Length) - startCharacter + 1) / 2 > UnifiedDiff.MAX_DIFF_SIZE_BYTES - output.Length {
                throw FileEffectFailure(StringKeys.S08_171)
            }
            let normalized = FileEffectEndings.Normalize(replacement.Substring(startCharacter), ending)
            let size = Encoding.UTF8.GetByteCount(normalized)
            CheckRemaining(output, size)
            let encoded = Encoding.UTF8.GetBytes(normalized)
            let textStart = if bomLength != 0 && change.Start == 0 && end > 0 { 1 } else { change.Start }
            let textLength = Math.Max(0, change.Start + change.Length - textStart)
            if InvalidSpans.Count != 0 && !bytes.AsSpan(start, end - start).SequenceEqual(encoded.AsSpan()) &&
                Text.AsSpan(textStart, textLength).SequenceEqual(Encoding.UTF8.GetString(encoded).AsSpan()) {
                throw FileEffectFailure(StringKeys.S08_175)
            }
            output.Write(encoded, 0, size)
            cursor = end
            textEnd = change.Start + change.Length
        }
        CopyUnchanged(output, cursor, bytes.Length - cursor)
        return output.ToArray()
    }

    internal func HasBytes(other []uint8) bool -> bytes.AsSpan().SequenceEqual(other.AsSpan())

    private func CopyUnchanged(output MemoryStream, offset int32, length int32) {
        CheckRemaining(output, length)
        output.Write(bytes, offset, length)
    }

    private func CheckRemaining(output MemoryStream, size int32) {
        if size > UnifiedDiff.MAX_DIFF_SIZE_BYTES - output.Length {
            throw FileEffectFailure(StringKeys.S08_171)
        }
    }

    private func Offset(index int32) int32 {
        let offset = offsets[index]
        if offset < 0 { throw ArgumentException("A file edit cannot split a Unicode scalar.", nameof(index)) }
        return offset
    }
}

internal shared class FileEffectEndings {
    internal func Detect(text string, windows bool) string {
        var observed = 0
        var crlf = 0
        for i in 0 ... text.Length {
            if text[i] != '\n' { continue }
            observed++
            if i > 0 && text[i - 1] == '\r' { crlf++ }
            if observed == 5 { break }
        }
        return if crlf * 2 > observed || (observed == 0 && windows) { "\r\n" } else { "\n" }
    }

    internal func Normalize(text string, ending string) string {
        if ending.Length == 0 { return text }
        let lf = text.Replace("\r\n", "\n").Replace('\r', '\n')
        return if ending == "\n" { lf } else { lf.Replace("\n", ending) }
    }

    internal func ApplyAttributes(contents string, relativePath string, inherited string?) string? {
        var ending = inherited
        for line in contents.Split('\n') {
            let fields = line.TrimStart('\ufeff').Split([]char{' ', '\t', '\r'}, StringSplitOptions.RemoveEmptyEntries)
            if fields.Length < 2 || fields[0].StartsWith('#') || fields[0].StartsWith('!') ||
               fields[0].EndsWith('/') { continue }
            if !GitWildMatch.Matches(fields[0], relativePath) { continue }
            for i in 1 ... fields.Length {
                ending = switch fields[i] {
                    case "eol=lf": "\n"
                    case "eol=crlf": "\r\n"
                    case "!eol" or "-eol": nil
                    default: ending
                }
            }
        }
        return ending
    }
}
