package Galaxy.Runtime.Core

import Galaxy.Runtime.Core.Providers
import System
import System.Collections.Generic
import System.Text

internal shared class RepetitionDetector {
    internal const Capacity int32 = 120
    private let windows [](int32, int32) = [](int32, int32){(1, 10), (10, 30), (20, 45), (30, 60), (60, 120)}

    // The shortest period need not divide the window: its last cycle can be partial.
    internal func Detect(chunks IReadOnlyList[string]) bool -> Scan(chunks, [120]int32, List[string](Capacity))

    internal func Scan(chunks IReadOnlyList[string], prefix []int32, nonWhitespace List[string]) bool {
        if chunks.Count < 10 { return false }
        let start = Math.Max(0, chunks.Count - Capacity)
        if HasPeriod(chunks, start, prefix) { return true }
        nonWhitespace.Clear()
        for i in start ... chunks.Count {
            if !string.IsNullOrWhiteSpace(chunks[i]) { nonWhitespace.Add(chunks[i]) }
        }
        return nonWhitespace.Count != chunks.Count - start && HasPeriod(nonWhitespace, 0, prefix)
    }

    private func HasPeriod(chunks IReadOnlyList[string], start int32, prefix []int32) bool {
        for (maxPeriod, size) in windows {
            let offset = chunks.Count - size
            if offset < start { break }
            var matched = 0
            for i in 1 ... size {
                let text = chunks[offset + i]
                while matched > 0 && text != chunks[offset + matched] { matched = prefix[matched - 1] }
                if text == chunks[offset + matched] { matched++ }
                prefix[i] = matched
            }
            if size - matched <= maxPeriod { return true }
        }
        return false
    }
}

internal sealed class TurnRepetition {
    internal var Detected bool
}

internal sealed class StreamRepetition(turn TurnRepetition) {
    private let chunks List[string] = List[string](RepetitionDetector.Capacity)
    private let nonWhitespace List[string] = List[string](RepetitionDetector.Capacity)
    private let prefix []int32 = [120]int32
    private let words Queue[string] = Queue[string]()
    private let partialWord StringBuilder = StringBuilder()
    private var channel StreamOutput?

    internal func Observe(text string, output StreamOutput) bool {
        if turn.Detected || text == "" { return false }
        if chunks.Count == RepetitionDetector.Capacity { chunks.RemoveAt(0) }
        chunks.Add(text)
        if RepetitionDetector.Scan(chunks, prefix, nonWhitespace) { return Report() }
        if channel != output {
            FinishWord()
            channel = output
        }
        for character in text {
            if char.IsWhiteSpace(character) { FinishWord() }
            else { let _ = partialWord.Append(character) }
        }
        return false
    }

    internal func ObserveCancellation() bool {
        if turn.Detected { return false }
        FinishWord()
        return RepetitionDetector.Detect(words.ToArray()) && Report()
    }

    private func FinishWord() {
        if partialWord.Length == 0 { return }
        Push(words, partialWord.ToString())
        let _ = partialWord.Clear()
    }

    private func Report() bool {
        turn.Detected = true
        return true
    }

    private func Push(items Queue[string], text string) {
        if items.Count == RepetitionDetector.Capacity { let _ = items.Dequeue() }
        items.Enqueue(text)
    }
}
