package Galaxy.Base.Tokens

import Galaxy.Base.Concurrency
import System
import System.Collections.Generic
import System.Globalization
import System.IO
import System.IO.Compression
import System.Text
import System.Text.RegularExpressions
import System.Threading
import System.Threading.Tasks

/// Counts ordinary text with o200k_base. Special-token spellings are treated as ordinary text.
public shared class O200kTokenizer {
    private let ranks Lazy[Task[BpeRanks]] = Lazy[Task[BpeRanks]](StartWarmup)
    private let pieces Regex = Regex(
        "[^\\r\\n\\p{L}\\p{N}]?[\\p{Lu}\\p{Lt}\\p{Lm}\\p{Lo}\\p{M}]*[\\p{Ll}\\p{Lm}\\p{Lo}\\p{M}]+(?i:'s|'t|'re|'ve|'m|'ll|'d)?|" +
        "[^\\r\\n\\p{L}\\p{N}]?[\\p{Lu}\\p{Lt}\\p{Lm}\\p{Lo}\\p{M}]+[\\p{Ll}\\p{Lm}\\p{Lo}\\p{M}]*(?i:'s|'t|'re|'ve|'m|'ll|'d)?|" +
        "\\p{N}{1,3}| ?[^\\s\\p{L}\\p{N}]+[\\r\\n/]*|\\s*[\\r\\n]+|\\s+(?!\\S)|\\s+",
        RegexOptions.CultureInvariant)

    public func WarmUp() Task -> ranks.Value

    public func Count(text string) int32 {
        if text.Length == 0 { return 0 }
        let bpe = ranks.Value.GetAwaiter().GetResult()
        let (input, offsets) = ScalarView(text)
        var count = 0
        let matches = pieces.EnumerateMatches(input.AsSpan())
        var cursor = matches.GetEnumerator()
        while cursor.MoveNext() {
            let match = cursor.Current
            let start = if offsets.Length == 0 { match.Index } else { offsets[match.Index] }
            let end = if offsets.Length == 0 { start + match.Length } else { offsets[match.Index + match.Length] }
            count += bpe.Count(text.Substring(start, end - start))
        }
        return count
    }

    private func StartWarmup() Task[BpeRanks] {
        let completion = TaskCompletionSource[BpeRanks](TaskCreationOptions.RunContinuationsAsynchronously)
        let _ = DedicatedThreadFactory.Start(DedicatedThreadNames.TokenizerWarmup, ThreadStart(() -> {
            try { completion.SetResult(BpeRanks.Load()) }
            catch (error Exception) { completion.SetException(error) }
        }))
        return completion.Task
    }

    // .NET regex categories see individual UTF-16 code units. Present each supplementary
    // scalar as one BMP character of the same relevant category, but encode the original text.
    private func ScalarView(text string) (string, []int32) {
        for ch in text {
            if char.IsSurrogate(ch) { return ProjectScalars(text) }
        }
        return (text, Array.Empty[int32]())
    }

    private func ProjectScalars(text string) (string, []int32) {
        let projected = StringBuilder(text.Length)
        let offsets = [text.Length + 1]int32
        var index = 0
        while index < text.Length {
            offsets[projected.Length] = index
            let ch = text[index]
            if char.IsHighSurrogate(ch) && index + 1 < text.Length && char.IsLowSurrogate(text[index + 1]) {
                let category = CharUnicodeInfo.GetUnicodeCategory(text, index)
                let _ = projected.Append(switch category {
                    case UnicodeCategory.UppercaseLetter: 'A'
                    case UnicodeCategory.LowercaseLetter: 'a'
                    case UnicodeCategory.TitlecaseLetter: 'ǅ'
                    case UnicodeCategory.ModifierLetter: 'ʰ'
                    case UnicodeCategory.OtherLetter: '中'
                    case UnicodeCategory.NonSpacingMark or UnicodeCategory.SpacingCombiningMark or UnicodeCategory.EnclosingMark: '\u0301'
                    case UnicodeCategory.DecimalDigitNumber or UnicodeCategory.LetterNumber or UnicodeCategory.OtherNumber: '0'
                    default: '�'
                })
                index += 2
            } else {
                let _ = projected.Append(if char.IsSurrogate(ch) { '�' } else { ch })
                index++
            }
        }
        offsets[projected.Length] = text.Length
        return (projected.ToString(), offsets)
    }
}

internal sealed class BpeRanks(ranks Dictionary[string, int32]) {
    shared {
        internal func Load() BpeRanks {
            using let resource = typeof(BpeRanks).Assembly.GetManifestResourceStream("Galaxy.Tokens.o200k_base")
                ?? throw InvalidOperationException("The built-in token ranks are missing.")
            using let compressed = GZipStream(resource, CompressionMode.Decompress)
            using let packed = MemoryStream(1597668)
            compressed.CopyTo(packed)
            let bytes = packed.GetBuffer()
            let ranks = Dictionary[string, int32](199998, StringComparer.Ordinal)
            var offset = 0
            for rank in 0 ... 199998 {
                let size = int32(bytes[offset])
                ranks.Add(Encoding.Latin1.GetString(bytes, offset + 1, size), rank)
                offset += size + 1
            }
            return BpeRanks(ranks)
        }
    }

    internal func Count(piece string) int32 {
        let bytes = Encoding.Latin1.GetString(Encoding.UTF8.GetBytes(piece))
        if ranks.ContainsKey(bytes) { return 1 }
        let length = bytes.Length
        let next = [length + 1]int32
        let previous = [length + 1]int32
        let merges = PriorityQueue[(int32, int32, int32), (int32, int32)]()
        for i in 0 ... length {
            previous[i + 1] = i
            next[i] = i + 1
        }
        previous[0] = -1
        for i in 0 ... length - 1 { Enqueue(bytes, merges, i, i + 1, i + 2) }
        var count = length
        while merges.TryDequeue(out let candidate, out _) {
            let (left, middle, right) = candidate
            if next[left] != middle || next[middle] != right { continue }
            next[left] = right
            previous[right] = left
            next[middle] = -1
            count--
            if previous[left] >= 0 { Enqueue(bytes, merges, previous[left], left, right) }
            if right < length { Enqueue(bytes, merges, left, right, next[right]) }
        }
        return count
    }

    private func Enqueue(bytes string, merges PriorityQueue[(int32, int32, int32), (int32, int32)],
                         left int32, middle int32, right int32) {
        if ranks.GetAlternateLookup[ReadOnlySpan[char]]().TryGetValue(bytes.AsSpan(left, right - left), out let rank) {
            merges.Enqueue((left, middle, right), (rank, left))
        }
    }
}
