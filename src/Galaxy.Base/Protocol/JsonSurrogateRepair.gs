package Galaxy.Base.Protocol

import System

internal shared class JsonSurrogateRepair {
    // Replace unpaired escapes without changing token offsets or touching literal
    // backslashes and valid pairs. Leave invalid JSON escapes for the parser.
    internal func Repair(raw []uint8) []uint8 {
        let copy = RepairedCopy(ReadOnlySpan[uint8](raw))
        return copy.Length == 0 ? raw : copy
    }

    internal func Repair(source ReadOnlyMemory[uint8]) ReadOnlyMemory[uint8] {
        let copy = RepairedCopy(source.Span)
        return copy.Length == 0 ? source : ReadOnlyMemory[uint8](copy)
    }

    // Returns an empty array when no unpaired escape needs replacement.
    private func RepairedCopy(raw ReadOnlySpan[uint8]) []uint8 {
        var copy = Array.Empty[uint8]()
        var offset = 0
        while offset < raw.Length {
            let next = raw.Slice(offset).IndexOf(uint8('\\'))
            let slash = next < 0 ? -1 : offset + next
            if slash < 0 || slash + 1 == raw.Length { break }
            offset = slash + 2
            if raw[slash + 1] != uint8('u') || slash > raw.Length - 6 { continue }
            let code = HexCodeUnit(raw, offset)
            if code < 0 { continue }
            offset = slash + 6
            if code < 0xD800 || code > 0xDFFF { continue }
            if code <= 0xDBFF && offset <= raw.Length - 6 &&
                raw[offset] == uint8('\\') && raw[offset + 1] == uint8('u') {
                let nextCode = HexCodeUnit(raw, offset + 2)
                if nextCode >= 0xDC00 && nextCode <= 0xDFFF {
                    offset += 6
                    continue
                }
            }
            if copy.Length == 0 { copy = raw.ToArray() }
            copy[slash + 2] = uint8('F')
            copy[slash + 3] = uint8('F')
            copy[slash + 4] = uint8('F')
            copy[slash + 5] = uint8('D')
        }
        return copy
    }

    internal func HexCodeUnit(raw ReadOnlySpan[uint8], start int32) int32 {
        var code = 0
        for i in start ... start + 4 {
            let c = int32(raw[i])
            let folded = c | 0x20
            let nibble = if c >= int32('0') && c <= int32('9') { c - int32('0') }
                         else if folded >= int32('a') && folded <= int32('f') { folded - int32('a') + 10 }
                         else { -1 }
            if nibble < 0 { return -1 }
            code = (code << 4) | nibble
        }
        return code
    }
}
