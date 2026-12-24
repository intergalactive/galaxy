package Galaxy.Runtime.Core.Events

import Galaxy.Runtime.Core.Providers
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Linq

internal data class PendingToolCall(Call ToolCall, TurnId string?, IssuedAt int64)
internal data class PendingToolCompletion(Result CanonicalMessage, TurnId string?, Success bool, IssuedCount int64)

internal data class PendingToolMatches(Calls ImmutableList[PendingToolCall], Completions ImmutableList[PendingToolCompletion],
                                       Published ImmutableList[CanonicalMessage], IssuedCount int64) {
    shared {
        internal let Empty PendingToolMatches = PendingToolMatches(ImmutableList[PendingToolCall].Empty,
            ImmutableList[PendingToolCompletion].Empty, ImmutableList[CanonicalMessage].Empty, 0)
    }

    internal func Issue(call ToolCall, turnId string?) PendingToolMatches ->
        this with { Calls = Calls.Add(PendingToolCall(call, turnId, IssuedCount)), IssuedCount = IssuedCount + 1 }
}

internal class ToolCompletionMatching {
    shared {
        internal func Eligible(call PendingToolCall, result PendingToolCompletion) bool ->
            call.IssuedAt < result.IssuedCount && (!result.Success || call.Call.PrecomputedFailure == nil) &&
            (result.TurnId == nil || call.TurnId == nil || call.TurnId == result.TurnId)

        internal func Resolve(batch PendingToolMatches, history ImmutableList[CanonicalMessage])
            (PendingToolMatches, ImmutableList[CanonicalMessage]) {
            let calls = batch.Calls.ToArray()
            let completions = batch.Completions.ToArray()
            let assigned = GC.AllocateArray[int32](calls.Length)
            let used = GC.AllocateArray[bool](completions.Length)
            let exact = GC.AllocateArray[bool](calls.Length)
            for j in 0 ... completions.Length {
                let result = completions[j]
                if result.TurnId == nil { continue }
                let i = ExactOccurrence(calls, assigned, result)
                if i >= 0 {
                    assigned[i] = j + 1
                    used[j] = true
                    exact[i] = true
                }
            }

            var needed = Maximum(calls, completions, exact, used, 0)
            // Fix the earliest compatible pair only if the remaining graph can still reach the maximum.
            for i in 0 ... calls.Length {
                if exact[i] || needed == 0 { continue }
                for j in 0 ... completions.Length {
                    if used[j] || !Eligible(calls[i], completions[j]) { continue }
                    used[j] = true
                    if needed == 1 || Maximum(calls, completions, exact, used, i + 1) == needed - 1 {
                        assigned[i] = j + 1
                        needed--
                        break
                    }
                    used[j] = false
                }
            }

            let remaining = ImmutableList.CreateBuilder[PendingToolCall]()
            let pending = ImmutableList.CreateBuilder[PendingToolCompletion]()
            let published = ImmutableList.CreateBuilder[CanonicalMessage]()
            let finalized = GC.AllocateArray[bool](completions.Length)
            var chat = if batch.Published.IsEmpty { history } else {
                let previous = HashSet[CanonicalMessage](batch.Published, ReferenceEqualityComparer.Instance)
                history.RemoveAll(message -> previous.Contains(message))
            }
            for i in 0 ... calls.Length {
                if !exact[i] { remaining.Add(calls[i]) }
                if assigned[i] == 0 { continue }
                let j = assigned[i] - 1
                let result = completions[j].Result with { PairedCall = calls[i].Call }
                chat = chat.Add(result)
                if exact[i] { finalized[j] = true } else { published.Add(result) }
            }
            // Exact bindings are stable. Fully answered legacy groups and isolated pairs need no rematching state.
            if remaining.Count == published.Count && (remaining.Count <= 1 || !remaining.Exists(call -> call.TurnId != nil)) {
                return (PendingToolMatches.Empty, chat)
            }
            let retained = Dictionary[(string?, bool, int32), int32]()
            for j in 0 ... completions.Length {
                if finalized[j] { continue }
                let result = completions[j]
                var degree = 0
                for call in remaining {
                    if Eligible(call, result) { degree++ }
                }
                if degree == 0 { continue }
                // Equal turn, outcome, and degree describe the same prefix of eligible calls.
                let group = (result.TurnId, result.Success, degree)
                let count = retained.GetValueOrDefault(group)
                if count >= degree { continue }
                retained[group] = count + 1
                pending.Add(result)
            }
            return (PendingToolMatches(remaining.ToImmutable(), pending.ToImmutable(), published.ToImmutable(), batch.IssuedCount), chat)
        }

        private func ExactOccurrence(calls []PendingToolCall, assigned []int32, result PendingToolCompletion) int32 {
            var first = -1
            for i in 0 ... calls.Length {
                let call = calls[i]
                if assigned[i] != 0 || call.TurnId != result.TurnId || !Eligible(call, result) { continue }
                // A known turn emits its precomputed failures before executable results.
                if result.Success || call.Call.PrecomputedFailure != nil { return i }
                if first < 0 { first = i }
            }
            return first
        }

        private func Maximum(calls []PendingToolCall, completions []PendingToolCompletion, exact []bool, used []bool, start int32) int32 {
            if start >= calls.Length { return 0 }
            let owners = GC.AllocateArray[int32](completions.Length)
            var count = 0
            for i in start ... calls.Length {
                if !exact[i] && Augment(calls, completions, used, owners, GC.AllocateArray[bool](completions.Length), i) {
                    count++
                }
            }
            return count
        }

        private func Augment(calls []PendingToolCall, completions []PendingToolCompletion, used []bool,
                             owners []int32, visited []bool, i int32) bool {
            for j in 0 ... completions.Length {
                if used[j] || visited[j] || !Eligible(calls[i], completions[j]) { continue }
                visited[j] = true
                if owners[j] == 0 || Augment(calls, completions, used, owners, visited, owners[j] - 1) {
                    owners[j] = i + 1
                    return true
                }
            }
            return false
        }
    }
}
