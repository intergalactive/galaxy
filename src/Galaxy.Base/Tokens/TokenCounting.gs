package Galaxy.Base.Tokens

import System
import System.Collections.Generic

public data struct TokenCount(Tokens decimal, Approximate bool = false)

/// One cache per session. A sample budget is in UTF-16 units; zero always means exact.
public sealed class SessionTokenCounts {
    private let gate object = Object()
    private let order LinkedList[(string, int32)] = LinkedList[(string, int32)]()
    private let cached Dictionary[(string, int32), (TokenCount, LinkedListNode[(string, int32)])] =
        Dictionary[(string, int32), (TokenCount, LinkedListNode[(string, int32)])]()

    public func Count(text string, sampleBudget int32 = 0) TokenCount {
        if sampleBudget != 0 && sampleBudget < 4 { throw ArgumentOutOfRangeException(nameof(sampleBudget)) }
        if text.Length == 0 { return TokenCount(0m) }
        let budget = if text.Length > sampleBudget { sampleBudget } else { 0 }
        let key = (text, budget)
        lock gate {
            if cached.TryGetValue(key, out let hit) {
                let (count, node) = hit
                order.Remove(node)
                order.AddLast(node)
                return count
            }
        }
        let result = if budget == 0 { TokenCount(decimal(O200kTokenizer.Count(text))) } else { Sample(text, budget) }
        lock gate {
            if !cached.ContainsKey(key) {
                if order.Count == 256 {
                    let oldest = order.First!!
                    let _ = cached.Remove(oldest.Value)
                    order.RemoveFirst()
                }
                cached.Add(key, (result, order.AddLast(key)))
            }
        }
        return result
    }

    private func Sample(text string, budget int32) TokenCount {
        let width = budget / 4
        var units = 0
        var tokens = 0
        for i in 0 ... 4 {
            let start = ScalarBoundary(text, int32(int64(text.Length - width) * i / 3))
            let end = ScalarBoundary(text, int32(int64(text.Length - width) * i / 3) + width)
            tokens += O200kTokenizer.Count(text.Substring(start, end - start))
            units += end - start
        }
        return TokenCount(decimal(tokens) * text.Length / units, true)
    }

    private func ScalarBoundary(text string, index int32) int32 ->
        if index > 0 && index < text.Length && char.IsHighSurrogate(text[index - 1]) &&
            char.IsLowSurrogate(text[index]) { index + 1 } else { index }
}

public sealed class PromptTokenTally(cache SessionTokenCounts, messageMultiplier decimal = 1m,
                                    claude bool = false, sampleBudget int32 = 0) {
    private var tokens decimal
    private var framing decimal
    private var approximate bool

    public prop Result TokenCount -> TokenCount(tokens + framing * messageMultiplier, approximate)

    public func AddMessage(isTool bool = false, assistantToolCalls int32 = 0, name string? = nil) {
        framing += if isTool { 5m } else { 4m }
        framing += if assistantToolCalls > 1 { 24m } else if assistantToolCalls == 1 { 4m } else { 0m }
        if name != nil {
            framing += 1m
            AddText(name)
        }
    }

    public func AddText(text string?, reasoning bool = false) {
        if text == nil { return }
        let count = cache.Count(text, sampleBudget)
        tokens += count.Tokens * (if reasoning { 2m } else { 1m })
        approximate = approximate || count.Approximate
    }

    public func AddToolDefinitions(json string, hasDefinitions bool) {
        if hasDefinitions {
            AddText(json)
            tokens += 5m
        }
    }

    public func AddImage(detail string? = nil) {
        tokens += if claude { 750m } else if detail == "low" { 85m } else { 1105m }
    }

    // ASCII contributes one byte per character; non-ASCII text contributes its UTF-16 units.
    public func AddFile(data string, filename string) { AddFileBytes(data.Length, filename) }

    public func AddFileBytes(byteCount int64, filename string) {
        ArgumentOutOfRangeException.ThrowIfNegative(byteCount)
        tokens += (decimal(byteCount) + filename.Length) / 4m
    }
}
