package Galaxy.Runtime.Core

import System
import System.Text

internal shared class NativeDocumentDetector {
    private let Header []uint8 = Encoding.ASCII.GetBytes("%PDF-")
    private let Eof []uint8 = Encoding.ASCII.GetBytes("%%EOF")
    private let StartXref []uint8 = Encoding.ASCII.GetBytes("startxref")
    private let Xref []uint8 = Encoding.ASCII.GetBytes("xref")
    private let Trailer []uint8 = Encoding.ASCII.GetBytes("trailer")
    private let XrefType []uint8 = Encoding.ASCII.GetBytes("/XRef")
    private let Root []uint8 = Encoding.ASCII.GetBytes("/Root")
    private let Size []uint8 = Encoding.ASCII.GetBytes("/Size")
    private let OpenDict []uint8 = Encoding.ASCII.GetBytes("<<")
    private let CloseDict []uint8 = Encoding.ASCII.GetBytes(">>")
    private let Obj []uint8 = Encoding.ASCII.GetBytes("obj")
    private let EndObj []uint8 = Encoding.ASCII.GetBytes("endobj")
    private let StreamStart []uint8 = Encoding.ASCII.GetBytes("stream")
    private let StreamEnd []uint8 = Encoding.ASCII.GetBytes("endstream")

    internal func Available(mime string) bool -> mime == "application/pdf"

    internal func Verify(mime string, bytes ReadOnlySpan[uint8]) bool {
        if !Available(mime) || bytes.Length < 32 || !bytes.StartsWith(Header) ||
            bytes[6] != uint8('.') || (bytes[8] != uint8('\r') && bytes[8] != uint8('\n')) { return false }
        if !((bytes[5] == uint8('1') && bytes[7] >= uint8('0') && bytes[7] <= uint8('7')) ||
            (bytes[5] == uint8('2') && bytes[7] == uint8('0'))) { return false }
        var end = bytes.Length
        while end > 0 && IsWhitespace(bytes[end - 1]) { end-- }
        let document = bytes.Slice(0, end)
        if !document.EndsWith(Eof) { return false }
        let beforeEof = document.Slice(0, end - Eof.Length)
        let start = beforeEof.LastIndexOf(StartXref)
        if start < 9 || !IsWhitespace(beforeEof[start - 1]) { return false }
        let offsetText = beforeEof.Slice(start + StartXref.Length)
        if offsetText.IsEmpty || !IsWhitespace(offsetText[0]) { return false }
        var position = 0
        while position < offsetText.Length && IsWhitespace(offsetText[position]) { position++ }
        let digits = position
        var offset = 0
        while position < offsetText.Length && offsetText[position] >= uint8('0') && offsetText[position] <= uint8('9') {
            let digit = int32(offsetText[position] - uint8('0'))
            if offset > (start - digit) / 10 { return false }
            offset = 10 * offset + digit
            position++
        }
        if position == digits || position == offsetText.Length || offset < 9 || offset >= start { return false }
        while position < offsetText.Length && IsWhitespace(offsetText[position]) { position++ }
        if position != offsetText.Length { return false }
        let section = bytes.Slice(offset, start - offset)
        if section.StartsWith(Xref) && section.Length > Xref.Length && IsWhitespace(section[Xref.Length]) {
            let trailer = section.LastIndexOf(Trailer)
            if trailer <= Xref.Length || bytes.Slice(9, offset - 9).IndexOf(EndObj) < 0 { return false }
            return HasXrefEntry(section.Slice(Xref.Length, trailer - Xref.Length)) &&
                ValidDictionary(section.Slice(trailer + Trailer.Length), Root)
        }
        // PDF 1.5+ can point at a cross-reference stream instead of a table.
        let headerEnd = ObjectHeaderEnd(section)
        if headerEnd < 0 { return false }
        let body = section.Slice(headerEnd)
        let stream = body.IndexOf(StreamStart)
        let streamEnd = body.LastIndexOf(StreamEnd)
        return stream >= 0 && streamEnd > stream && body.LastIndexOf(EndObj) > streamEnd &&
            ValidDictionary(body.Slice(0, stream), XrefType)
    }

    private func ObjectHeaderEnd(bytes ReadOnlySpan[uint8]) int32 {
        var index = 0
        for _ in 0 ... 2 {
            let start = index
            while index < bytes.Length && bytes[index] >= 48 && bytes[index] <= 57 { index++ }
            if index == start || index == bytes.Length || !IsWhitespace(bytes[index]) { return -1 }
            while index < bytes.Length && IsWhitespace(bytes[index]) { index++ }
        }
        let tail = bytes.Slice(index)
        return if tail.StartsWith(Obj) && tail.Length > Obj.Length &&
            (IsWhitespace(tail[Obj.Length]) || tail[Obj.Length] == uint8('<')) { index + Obj.Length } else { -1 }
    }

    private func ValidDictionary(bytes ReadOnlySpan[uint8], required []uint8) bool {
        let openIndex = bytes.IndexOf(OpenDict)
        let closeIndex = bytes.LastIndexOf(CloseDict)
        if openIndex < 0 || closeIndex <= openIndex { return false }
        let fields = bytes.Slice(openIndex, closeIndex - openIndex)
        return HasName(fields, required) && HasName(fields, Size)
    }

    private func HasName(bytes ReadOnlySpan[uint8], name []uint8) bool {
        var remaining = bytes
        for {
            let offset = remaining.IndexOf(name)
            if offset < 0 { return false }
            remaining = remaining.Slice(offset + name.Length)
            if remaining.IsEmpty || IsWhitespace(remaining[0]) || (remaining[0] is 47 or 60 or 62) { return true }
        }
    }

    private func HasXrefEntry(bytes ReadOnlySpan[uint8]) bool {
        var index = 0
        while index < bytes.Length && IsWhitespace(bytes[index]) { index++ }
        // Skip the subsection header; the first row contains offset, generation and a status.
        while index < bytes.Length && bytes[index] != 10 && bytes[index] != 13 { index++ }
        while index < bytes.Length && IsWhitespace(bytes[index]) { index++ }
        if bytes.Length - index < 18 { return false }
        for column in 0 ... 17 {
            let value = bytes[index + column]
            if column is 10 or 16 {
                if value != 32 { return false }
            } else if value < 48 || value > 57 { return false }
        }
        return bytes[index + 17] is 102 or 110
    }

    private func IsWhitespace(value uint8) bool ->
        value is 0 or 9 or 10 or 12 or 13 or 32
}
