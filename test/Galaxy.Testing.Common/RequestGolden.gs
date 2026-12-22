package Galaxy.Testing.Common

import Galaxy.Runtime.Replay
import System
import System.IO
import System.Text
import System.Text.Encodings.Web
import System.Text.Json
import Xunit.Sdk

public enum RequestComparisonMode {
    Normalized,
    Raw
}

public shared class RequestGolden {
    private let utf8 UTF8Encoding = UTF8Encoding(false, true)

    // Returns a diff, or nil when the requests match. This method does no I/O.
    public func Compare(expected []uint8, actual []uint8, mode RequestComparisonMode,
                        captureOptions ReplayNormalizationOptions? = nil,
                        liveOptions ReplayNormalizationOptions? = nil) string? {
        switch mode {
            case RequestComparisonMode.Normalized {
                let capture = ReplayRequestNormalizer.NormalizeJson(utf8.GetString(expected), captureOptions)
                let live = ReplayRequestNormalizer.NormalizeJson(utf8.GetString(actual), liveOptions)
                let result = ReplayRequestComparer.Compare(capture, live)
                return if result.IsEqual { nil } else { result.FormatReport() }
            }
            case RequestComparisonMode.Raw {
                let common = Math.Min(expected.Length, actual.Length)
                var offset = 0
                while offset < common && expected[offset] == actual[offset] { offset++ }
                if offset == expected.Length && offset == actual.Length { return nil }
                return "Raw request mismatch at byte offset $offset (zero-based):\n" +
                    "- expected ${DescribeByte(expected, offset)}\n+ actual   ${DescribeByte(actual, offset)}"
            }
            default { throw ArgumentOutOfRangeException("mode") }
        }
    }

    public func MatchesFile(path string, actual []uint8, mode RequestComparisonMode,
                            captureOptions ReplayNormalizationOptions? = nil,
                            liveOptions ReplayNormalizationOptions? = nil) {
        if !File.Exists(path) {
            throw XunitException("Request golden not found: '$path'. Run the explicit request golden update command to create it.")
        }
        let diff = Compare(File.ReadAllBytes(path), actual, mode, captureOptions, liveOptions)
        if diff != nil { throw XunitException("Golden '$path':\n$diff") }
    }

    private func DescribeByte(bytes []uint8, offset int32) string {
        let detail = if offset == bytes.Length { "<end of file>" } else { "0x${bytes[offset]:X2}" }
        let start = Math.Max(0, offset - 24)
        let length = Math.Min(bytes.Length - start, offset - start + 24)
        let context = JsonEncodedText.Encode(Encoding.UTF8.GetString(bytes, start, length),
            JavaScriptEncoder.UnsafeRelaxedJsonEscaping)
        return "$detail (near \"$context\")"
    }
}
