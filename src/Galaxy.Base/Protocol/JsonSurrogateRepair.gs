package Galaxy.Base.Protocol

import System

internal shared class JsonSurrogateRepair {
    // Replace unpaired escapes without changing token offsets or touching literal
    // backslashes and valid pairs. Leave invalid JSON escapes for the parser.
    internal func Repair(raw []uint8) []uint8 {
        var copy = raw
        var offset = 0
        while offset < raw.Length {
            let slash = Array.IndexOf[uint8](raw, uint8('\\'), offset)
            if slash < 0 || slash + 1 == raw.Length { break }
            offset = slash + 2
            if raw[slash + 1] != uint8('u') || slash > raw.Length - 6 { continue }
            let code = HexCodeUnit(ReadOnlySpan[uint8](raw), offset)
            if code < 0 { continue }
            offset = slash + 6
            if code < 0xD800 || code > 0xDFFF { continue }
            if code <= 0xDBFF && offset <= raw.Length - 6 &&
                raw[offset] == uint8('\\') && raw[offset + 1] == uint8('u') {
                let nextCode = HexCodeUnit(ReadOnlySpan[uint8](raw), offset + 2)
                if nextCode >= 0xDC00 && nextCode <= 0xDFFF {
                    offset += 6
                    continue
                }
            }
            if Object.ReferenceEquals(copy, raw) { copy = raw.AsSpan().ToArray() }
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
