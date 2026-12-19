package Galaxy.Base.Redaction

import System
import System.Text.RegularExpressions

// Signatures, offsets and alphabets: ADR-0021. These are shape checks,
// not credential verification. Fixed-size candidates need at most 150 chars.
internal shared class TokenPatterns {
    internal let Signatures []string = []string{
        "eyJ0eXAiOi", "eyJhbGciOi", "eyJ4NXQiOi", "eyJraWQiOi",
        "Bearer", "Password=", "Pwd=", "-Password", "-Pwd", "x-ghcr-signature=",
        "ghp_", "gho_", "ghu_", "ghs_", "ghr_", "github_pat_", "v1.", "oy2", "npm_", "galaxyrd_",
        "7Q~", "8Q~", "APIM", "ACDb", "+ASt", "+ABa", "+AMC", "AzFu", "AzSe", "+ACR",
        "AzCa", "AIoT", "+ASb", "+AEh", "+ARm", "AZEG", "JQQJ", "sig=", "dsas_secret="
    }

    private enum Alphabet { Alnum, Base64, Url, Unreserved, Base32, Hex, Pat }

    private let alnum Regex = Shape("[A-Za-z0-9]")
    private let base64 Regex = Shape("[A-Za-z0-9+/]")
    private let url Regex = Shape("[A-Za-z0-9_-]")
    private let unreserved Regex = Shape("[A-Za-z0-9._~-]")
    private let base32 Regex = Shape("[A-Za-z2-7]")
    private let hex Regex = Shape("[A-Fa-f0-9]")
    private let pat Regex = Shape("[A-Za-z0-9_]")

    private func Shape(alphabet string) Regex {
        return Regex("\\A" + alphabet + "+\\z", RegexOptions.CultureInvariant | RegexOptions.NonBacktracking)
    }

    private func InSet(c char, alphabet Alphabet) bool {
        return switch alphabet {
            case Alphabet.Hex: char.IsAsciiHexDigit(c)
            case Alphabet.Base32: char.IsAsciiLetter(c) || (c >= '2' && c <= '7')
            case Alphabet.Base64: char.IsAsciiLetterOrDigit(c) || c == '+' || c == '/'
            case Alphabet.Url: char.IsAsciiLetterOrDigit(c) || c == '-' || c == '_'
            case Alphabet.Pat: char.IsAsciiLetterOrDigit(c) || c == '_'
            case Alphabet.Unreserved: char.IsAsciiLetterOrDigit(c) || c == '-' || c == '_' || c == '.' || c == '~'
            default: char.IsAsciiLetterOrDigit(c)
        }
    }

    private func Valid(text string, start int32, count int32, alphabet Alphabet) bool {
        if start < 0 || count > text.Length - start {
            return false
        }
        let shape = switch alphabet {
            case Alphabet.Base64: base64
            case Alphabet.Url: url
            case Alphabet.Unreserved: unreserved
            case Alphabet.Base32: base32
            case Alphabet.Hex: hex
            case Alphabet.Pat: pat
            default: alnum
        }
        return shape.IsMatch(MemoryExtensions.AsSpan(text, start, count))
    }

    internal func Check(text string, end int32, signature string, pass RedactionPass) {
        let pos = end - signature.Length
        let insensitive = switch signature {
            case "Bearer" or "Password=" or "Pwd=" or "-Password" or "-Pwd" or "oy2" or
                    "x-ghcr-signature=" or "sig=" or "dsas_secret=": true
            default: false
        }
        if !insensitive && string.CompareOrdinal(text, pos, signature, 0, signature.Length) != 0 {
            return
        }
        switch signature {
            case "eyJ0eXAiOi" or "eyJhbGciOi" or "eyJ4NXQiOi" or "eyJraWQiOi" {
                pass.Variable(text, pos, end, RunKind.Jwt)
            }
            case "Bearer" or "-Password" or "-Pwd" {
                if end < text.Length && (text[end] == ' ' || text[end] == '\t' ||
                        (signature != "Bearer" && (text[end] == ':' || text[end] == '='))) {
                    let kind = if signature == "Bearer" { RunKind.Bearer } else { RunKind.Password }
                    pass.Variable(text, pos, end + 1, kind)
                }
            }
            case "Password=" or "Pwd=" { pass.Variable(text, pos, end, RunKind.Password) }
            case "x-ghcr-signature=" { pass.Variable(text, pos, end, RunKind.Signature) }
            case "sig=" or "dsas_secret=" {
                if pos == 0 || "?;&".Contains(text[pos - 1]) {
                    let stop = SasEnd(text, end)
                    if stop > end {
                        pass.Token(pos, stop)
                    }
                }
            }
            case "ghp_" or "gho_" or "ghu_" or "ghs_" or "ghr_" or "npm_" {
                Fixed(text, pass, pos, end, 36, Alphabet.Alnum)
            }
            case "github_pat_" { Fixed(text, pass, pos, end, 82, Alphabet.Pat) }
            case "galaxyrd_" { Fixed(text, pass, pos, end, 43, Alphabet.Url) }
            case "v1." { Fixed(text, pass, pos, end, 40, Alphabet.Hex) }
            case "oy2" { Fixed(text, pass, pos, end, 43, Alphabet.Base32) }
            case "7Q~" or "8Q~" {
                let count = if signature == "7Q~" { 31 } else { 34 }
                if Valid(text, pos - 3, 3, Alphabet.Unreserved) && Valid(text, end, count, Alphabet.Unreserved) {
                    pass.Token(pos - 3, end + count)
                }
            }
            case "APIM" or "ACDb" or "+ASt" or "+ABa" or "+AMC" or "AzFu" {
                let function = signature == "AzFu"
                let start = pos - (if function { 44 } else { 76 })
                let alphabet = if function { Alphabet.Url } else { Alphabet.Base64 }
                if text.Length - end >= 8 && "AQgw".Contains(text[end + 5]) &&
                        text[end + 6] == '=' && text[end + 7] == '=' &&
                        Valid(text, start, pos - start, alphabet) && Valid(text, end, 5, alphabet) {
                    pass.Token(start, end + 8)
                }
            }
            case "AzSe" or "+ACR" {
                let alphabet = if signature == "AzSe" { Alphabet.Alnum } else { Alphabet.Base64 }
                if text.Length - end >= 6 && text[end] >= 'A' && text[end] <= 'D' &&
                        Valid(text, pos - 42, 42, alphabet) && Valid(text, end + 1, 5, alphabet) {
                    pass.Token(pos - 42, end + 6)
                }
            }
            case "AzCa" or "AIoT" or "+ASb" or "+AEh" or "+ARm" or "AZEG" {
                if text.Length - end >= 7 && text[end] >= 'A' && text[end] <= 'P' && text[end + 6] == '=' &&
                        Valid(text, pos - 33, 33, Alphabet.Base64) && Valid(text, end + 1, 5, Alphabet.Base64) {
                    pass.Token(pos - 33, end + 7)
                }
            }
            case "JQQJ" {
                if Valid(text, pos - 52, 52, Alphabet.Alnum) && Valid(text, end, 28, Alphabet.Alnum) &&
                        text[end] == '9' && "9DH".Contains(text[end + 1]) &&
                        text[end + 3] >= 'A' && text[end + 3] <= 'L' && char.IsAsciiLetter(text[end + 20]) {
                    let padded = text.Length - end >= 32 && Valid(text, end + 28, 2, Alphabet.Alnum) &&
                        text[end + 30] == '=' && text[end + 31] == '='
                    pass.Token(pos - 52, end + (if padded { 32 } else { 28 }))
                }
            }
        }
    }

    private func Fixed(text string, pass RedactionPass, start int32, end int32, count int32, alphabet Alphabet) {
        if Valid(text, end, count, alphabet) {
            let stop = end + count
            let boundary = if stop == text.Length { pass.FinalWindow } else { !InSet(text[stop], alphabet) }
            pass.Fixed(start, stop, boundary)
        }
    }

    private func SasEnd(text string, start int32) int32 {
        var i = start
        while i < text.Length && i - start <= 129 {
            if i - start >= 43 {
                if text[i] == '=' {
                    return i + 1
                }
                if text.Length - i >= 3 && text[i] == '%' && text[i + 1] == '3' &&
                        (text[i + 2] == 'd' || text[i + 2] == 'D') {
                    return i + 3
                }
            }
            if text[i] != '%' && !InSet(text[i], Alphabet.Base64) {
                break
            }
            i++
        }
        return start
    }
}
