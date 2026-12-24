package Galaxy.Runtime.Core.Events

import Galaxy.Runtime.Core.Providers
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Linq

internal data class PendingToolCall(Call ToolCall, TurnId string?, IssuedAt int64)
internal data class PendingToolCompletion(Result CanonicalMessage, TurnId string?, Success bool, ArrivedAt int64,
                                          Candidates ImmutableHashSet[ToolCall], CrossesTurns bool)
internal data class PendingToolGroup(Calls ImmutableList[PendingToolCall], Completions ImmutableList[PendingToolCompletion],
                                     Published ImmutableList[CanonicalMessage]) {
    internal prop FullyAnswered bool -> Calls.Count == Published.Count
}

internal data class PendingToolMatches(Groups ImmutableList[PendingToolGroup], IssuedCount int64, CompletionCount int64) {
    shared {
        internal let Empty PendingToolMatches = PendingToolMatches(ImmutableList[PendingToolGroup].Empty, 0, 0)
    }

    internal func Issue(call ToolCall, turnId string?) PendingToolMatches ->
        this with {
            Groups = Groups.Add(PendingToolGroup(ImmutableList.Create(PendingToolCall(call, turnId, IssuedCount)),
                ImmutableList[PendingToolCompletion].Empty, ImmutableList[CanonicalMessage].Empty)),
            IssuedCount = IssuedCount + 1
        }
}

internal class ToolCompletionMatching {
    shared {
        internal func Complete(batch PendingToolMatches, message CanonicalMessage, turnId string?, success bool,
                               history ImmutableList[CanonicalMessage]) (PendingToolMatches, ImmutableList[CanonicalMessage]) {
            let affected = List[PendingToolGroup]()
            let untouched = ImmutableList.CreateBuilder[PendingToolGroup]()
            for group in batch.Groups {
                if (!group.FullyAnswered || turnId != nil) && group.Calls.Exists(call -> Compatible(call, turnId, success) &&
                    (!group.FullyAnswered || (turnId != nil && call.TurnId == turnId))) {
                    affected.Add(group)
                } else { untouched.Add(group) }
            }
            if affected.Count == 0 { return (batch, history) }

            let calls = affected.SelectMany(group -> group.Calls).OrderBy(call -> call.IssuedAt).ToArray()
            let completions = affected.SelectMany(group -> group.Completions).OrderBy(result -> result.ArrivedAt).ToList()
            let eligible = calls.Where(call -> Compatible(call, turnId, success)).ToArray()
            let candidates = eligible.Select(call -> call.Call).ToImmutableHashSet[ToolCall](ReferenceEqualityComparer.Instance)
            let firstTurn = eligible[0].TurnId
            completions.Add(PendingToolCompletion(message, turnId, success, batch.CompletionCount, candidates,
                eligible.Any(call -> call.TurnId != firstTurn)))
            let previous = HashSet[CanonicalMessage](affected.SelectMany(group -> group.Published), ReferenceEqualityComparer.Instance)
            let (remaining, chat) = Resolve(calls, completions.ToArray(),
                if previous.Count == 0 { history } else { history.RemoveAll(message -> previous.Contains(message)) },
                untouched.Any(group -> !group.FullyAnswered))
            untouched.AddRange(remaining)
            if untouched.All(group -> group.FullyAnswered) {
                let _ = untouched.RemoveAll(group -> group.Calls.All(call -> call.TurnId == group.Calls[0].TurnId))
            }
            return (batch with { Groups = untouched.ToImmutable(), CompletionCount = batch.CompletionCount + 1 }, chat)
        }

        private func Compatible(call PendingToolCall, turnId string?, success bool) bool ->
            (!success || call.Call.PrecomputedFailure == nil) && (turnId == nil || call.TurnId == nil || call.TurnId == turnId)

        private func Eligible(call PendingToolCall, result PendingToolCompletion) bool -> result.Candidates.Contains(call.Call)

        private func Resolve(calls []PendingToolCall, completions []PendingToolCompletion, history ImmutableList[CanonicalMessage],
                              otherUnanswered bool) (ImmutableList[PendingToolGroup], ImmutableList[CanonicalMessage]) {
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

            let finalized = GC.AllocateArray[bool](completions.Length)
            let published = Dictionary[int32, CanonicalMessage]()
            var chat = history
            for i in 0 ... calls.Length {
                if assigned[i] == 0 { continue }
                let j = assigned[i] - 1
                let result = completions[j].Result with { PairedCall = calls[i].Call }
                chat = chat.Add(result)
                if exact[i] { finalized[j] = true } else { published.Add(i, result) }
            }
            let remaining = ProvisionalGroups(calls, completions, exact, finalized, published,
                otherUnanswered || assigned.Contains(0))
            return (remaining, chat)
        }

        private func ProvisionalGroups(calls []PendingToolCall, completions []PendingToolCompletion, exact []bool,
                                       finalized []bool, published Dictionary[int32, CanonicalMessage],
                                       otherUnanswered bool) ImmutableList[PendingToolGroup] {
            // Removing exact pairs can disconnect the remaining compatibility graph.
            let parents = Enumerable.Range(0, calls.Length).ToArray()
            let anchors = GC.AllocateArray[int32](completions.Length)
            for j in 0 ... completions.Length {
                if finalized[j] { continue }
                for i in 0 ... calls.Length {
                    if exact[i] || !Eligible(calls[i], completions[j]) { continue }
                    if anchors[j] == 0 { anchors[j] = i + 1 }
                    else { parents[Root(parents, i)] = Root(parents, anchors[j] - 1) }
                }
            }
            let groups = Dictionary[int32, PendingToolGroupBuilder]()
            for i in 0 ... calls.Length {
                if exact[i] { continue }
                let root = Root(parents, i)
                if !groups.TryGetValue(root, out var group) {
                    group = PendingToolGroupBuilder()
                    groups.Add(root, group)
                }
                group.Calls.Add(calls[i])
                if published.TryGetValue(i, out let result) { group.Published.Add(result) }
            }
            for j in 0 ... completions.Length {
                if anchors[j] != 0 { groups[Root(parents, anchors[j] - 1)].Completions.Add(completions[j]) }
            }

            let remaining = ImmutableList.CreateBuilder[PendingToolGroup]()
            for group in groups.Values {
                let firstTurn = group.Calls[0].TurnId
                if group.Calls.Count == group.Published.Count && group.Calls.All(call -> call.TurnId == firstTurn) &&
                    (!otherUnanswered || group.Completions.All(result -> !result.CrossesTurns)) { continue }
                remaining.Add(Retain(group))
            }
            return remaining.ToImmutable()
        }

        private func Retain(group PendingToolGroupBuilder) PendingToolGroup {
            let pending = ImmutableList.CreateBuilder[PendingToolCompletion]()
            let retained = Dictionary[(string?, bool, string), int32]()
            for result in group.Completions {
                let eligible = group.Calls.Where(call -> Eligible(call, result)).ToArray()
                let key = (result.TurnId, result.Success, string.Join(",", eligible.Select(call -> call.IssuedAt)))
                let count = retained.GetValueOrDefault(key)
                if count >= eligible.Length { continue }
                retained[key] = count + 1
                pending.Add(result with {
                    Candidates = eligible.Select(call -> call.Call).ToImmutableHashSet[ToolCall](ReferenceEqualityComparer.Instance)
                })
            }
            return PendingToolGroup(group.Calls.ToImmutable(), pending.ToImmutable(), group.Published.ToImmutable())
        }

        private func Root(parents []int32, start int32) int32 {
            var i = start
            while parents[i] != i {
                parents[i] = parents[parents[i]]
                i = parents[i]
            }
            return i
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

internal class PendingToolGroupBuilder {
    internal let Calls ImmutableList[PendingToolCall].Builder = ImmutableList.CreateBuilder[PendingToolCall]()
    internal let Completions ImmutableList[PendingToolCompletion].Builder = ImmutableList.CreateBuilder[PendingToolCompletion]()
    internal let Published ImmutableList[CanonicalMessage].Builder = ImmutableList.CreateBuilder[CanonicalMessage]()
}
