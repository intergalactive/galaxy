package Galaxy.Runtime.Core.Events

import Galaxy.Runtime.Core.Providers
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Globalization
import System.Linq

internal data class PendingToolCall(Call ToolCall, TurnId string?, IssuedAt int64, InteractionId string?, Phase object?,
                                    TurnOccurrence object?, UserBoundary int64, Occurrence string? = nil)
internal data class PendingToolCompletion(Result CanonicalMessage, TurnId string?, Success bool, ArrivedAt int64,
                                          Candidates ImmutableHashSet[ToolCall], CrossesTurns bool, UserBoundary int64)
internal data class PendingToolGroup(Calls ImmutableList[PendingToolCall], Completions ImmutableList[PendingToolCompletion],
                                     Published ImmutableList[CanonicalMessage]) {
    internal prop FullyAnswered bool -> Calls.Count == Published.Count
}

internal data class PendingToolTurn(Id string?)

internal data class PendingToolMatches(Groups ImmutableDictionary[int64, PendingToolGroup],
                                      ByTurn ImmutableDictionary[PendingToolTurn, ImmutableHashSet[int64]],
                                      SuppressedTurns ImmutableDictionary[string, ImmutableHashSet[ReplayToolScope]],
                                      Retirable ImmutableHashSet[int64], UnansweredCount int32,
                                      IssuedCount int64, CompletionCount int64) {
    shared {
        internal let Empty PendingToolMatches = PendingToolMatches(ImmutableDictionary[int64, PendingToolGroup].Empty,
            ImmutableDictionary[PendingToolTurn, ImmutableHashSet[int64]].Empty,
            ImmutableDictionary[string, ImmutableHashSet[ReplayToolScope]].Empty, ImmutableHashSet[int64].Empty, 0, 0, 0)
    }

    internal func Issue(call ToolCall, turnId string?, interactionId string? = nil, phase object? = nil,
                        turnOccurrence object? = nil, userBoundary int64 = 0, occurrence string? = nil) PendingToolMatches ->
        Add(PendingToolGroup(ImmutableList.Create(PendingToolCall(call, turnId, IssuedCount, interactionId, phase, turnOccurrence, userBoundary, occurrence)),
            ImmutableList[PendingToolCompletion].Empty, ImmutableList[CanonicalMessage].Empty)) with { IssuedCount = IssuedCount + 1 }

    internal func GroupIdsInTurn(turnId string?) ImmutableHashSet[int64] ->
        ByTurn.GetValueOrDefault(PendingToolTurn(turnId)) ?? ImmutableHashSet[int64].Empty

    internal func BlocksTurnlessFallback(turnId string, interactionId string?) bool {
        if !SuppressedTurns.TryGetValue(turnId, out let scopes) { return false }
        return interactionId == nil || scopes.Contains(ReplayToolScope(turnId, nil)) ||
            scopes.Contains(ReplayToolScope(turnId, interactionId))
    }

    internal func Add(group PendingToolGroup) PendingToolMatches -> UpdateGroup(group, true)
    internal func Remove(group PendingToolGroup) PendingToolMatches -> UpdateGroup(group, false)

    internal func RetireAnswered() PendingToolMatches {
        if UnansweredCount != 0 { return this }
        var index = this
        for id in Retirable { index = index.Remove(Groups[id]) }
        return index
    }

    private func UpdateGroup(group PendingToolGroup, add bool) PendingToolMatches {
        let id = group.Calls[0].IssuedAt
        let turns = group.Calls.Select(call -> PendingToolTurn(call.TurnId)).ToImmutableHashSet()
        var buckets = ByTurn
        for turn in turns {
            let ids = buckets.GetValueOrDefault(turn) ?? ImmutableHashSet[int64].Empty
            let updated = if add { ids.Add(id) } else { ids.Remove(id) }
            buckets = if updated.IsEmpty { buckets.Remove(turn) } else { buckets.SetItem(turn, updated) }
        }
        return this with {
            Groups = if add { Groups.Add(id, group) } else { Groups.Remove(id) },
            ByTurn = buckets,
            Retirable = if !group.FullyAnswered || turns.Count != 1 { Retirable }
                else if add { Retirable.Add(id) } else { Retirable.Remove(id) },
            UnansweredCount = if group.FullyAnswered { UnansweredCount }
                else if add { UnansweredCount + 1 } else { UnansweredCount - 1 }
        }
    }
}

internal class ToolCompletionMatching {
    shared {
        internal func Occurrence(messageId string, index int32) string ->
            messageId + ":" + index.ToString(CultureInfo.InvariantCulture)

        internal func CanReceiveCompletion(call ToolCall) bool -> !call.ExecutionSuppressed

        internal func Issue(index ImmutableDictionary[ToolPairKey, PendingToolMatches], call ToolCall,
                            turnId string?, interactionId string?, phase object?, turnOccurrence object?, userBoundary int64,
                            occurrence string? = nil)
                            ImmutableDictionary[ToolPairKey, PendingToolMatches] {
            let key = ToolPairKey(call.Id, call.Caller?.CallerId)
            if !CanReceiveCompletion(call) { return Suppress(index, key, ReplayToolScope(turnId, interactionId)) }
            let pending = index.GetValueOrDefault(key) ?? PendingToolMatches.Empty
            return index.SetItem(key, pending.Issue(call, turnId, interactionId, phase, turnOccurrence, userBoundary, occurrence))
        }

        internal func Suppress(index ImmutableDictionary[ToolPairKey, PendingToolMatches], key ToolPairKey,
                               correlation ReplayToolScope) ImmutableDictionary[ToolPairKey, PendingToolMatches] {
            guard let turnId = correlation.TurnId else { return index }
            let pending = index.GetValueOrDefault(key) ?? PendingToolMatches.Empty
            let scopes = pending.SuppressedTurns.GetValueOrDefault(turnId) ?? ImmutableHashSet[ReplayToolScope].Empty
            return index.SetItem(key, pending with { SuppressedTurns = pending.SuppressedTurns.SetItem(turnId, scopes.Add(correlation)) })
        }

        internal func Complete(batch PendingToolMatches, message CanonicalMessage, turnId string?, success bool,
                               history ImmutableList[CanonicalMessage], interactionId string? = nil,
                               strict bool = false, userBoundary int64 = 0, occurrence string? = nil)
                               (PendingToolMatches, ImmutableList[CanonicalMessage], int32, int64) {
            let affected = List[PendingToolGroup]()
            var visited = 0
            var hasExact = false
            let allowTurnless = !strict && (turnId == nil || !batch.BlocksTurnlessFallback(turnId, interactionId))
            let exact = batch.GroupIdsInTurn(turnId)
            let primary = if turnId == nil { batch.Groups.Values } else { exact.Select(id -> batch.Groups[id]) }
            for group in primary {
                visited++
                if !CanAffect(group, turnId, interactionId, success, allowTurnless, occurrence) { continue }
                affected.Add(group)
                if turnId != nil {
                    hasExact = hasExact || group.Calls.Exists(call -> call.TurnId == turnId &&
                        Compatible(call, turnId, interactionId, success, allowTurnless, occurrence))
                }
            }
            // Turnless calls connected to the tagged turn are already in its groups.
            if turnId != nil && !hasExact && allowTurnless {
                for id in batch.GroupIdsInTurn(nil) {
                    if exact.Contains(id) { continue }
                    visited++
                    let group = batch.Groups[id]
                    if CanAffect(group, turnId, interactionId, success, allowTurnless, occurrence) { affected.Add(group) }
                }
            }
            if affected.Count == 0 { return (batch, history, visited, 0) }

            var interactionMatches ([]PendingToolCall)? = nil
            if turnId == nil && interactionId != nil && occurrence == nil {
                let compatible = affected.SelectMany(group -> group.Calls)
                    .Where(call -> Compatible(call, turnId, interactionId, success, allowTurnless, occurrence)).ToArray()
                let selected = InteractionOccurrences(compatible, success, strict)
                if selected == nil { return (batch, history, visited, 0) }
                interactionMatches = selected
                if selected.Length == 1 { let _ = affected.RemoveAll(group -> !group.Calls.Contains(selected[0])) }
            }
            let calls = affected.SelectMany(group -> group.Calls).OrderBy(call -> call.IssuedAt).ToArray()
            let eligible = interactionMatches ?? calls.Where(call -> Compatible(call, turnId, interactionId, success, allowTurnless, occurrence)).ToArray()
            if strict && turnId != nil && !OneTurnOccurrence(eligible) { return (batch, history, visited, 0) }
            var untouched = batch
            for group in affected { untouched = untouched.Remove(group) }
            let completions = affected.SelectMany(group -> group.Completions).OrderBy(result -> result.ArrivedAt).ToList()
            let candidates = eligible.Select(call -> call.Call).ToImmutableHashSet[ToolCall](ReferenceEqualityComparer.Instance)
            let firstTurn = eligible[0].TurnId
            completions.Add(PendingToolCompletion(message, turnId, success, batch.CompletionCount, candidates,
                eligible.Any(call -> call.TurnId != firstTurn), userBoundary))
            let previous = HashSet[CanonicalMessage](affected.SelectMany(group -> group.Published), ReferenceEqualityComparer.Instance)
            var scans int64 = 0
            let (remaining, chat) = Resolve(calls, completions.ToArray(),
                if previous.Count == 0 { history } else { history.RemoveAll(message -> previous.Contains(message)) },
                untouched.UnansweredCount != 0, ref scans)
            for group in remaining { untouched = untouched.Add(group) }
            return (untouched.RetireAnswered() with { CompletionCount = batch.CompletionCount + 1 }, chat, visited, scans)
        }

        private func CanAffect(group PendingToolGroup, turnId string?, interactionId string?, success bool, allowTurnless bool,
                               occurrence string?) bool ->
            (!group.FullyAnswered || turnId != nil) && group.Calls.Exists(call ->
                Compatible(call, turnId, interactionId, success, allowTurnless, occurrence) && (!group.FullyAnswered || call.TurnId == turnId))

        private func Compatible(call PendingToolCall, turnId string?, interactionId string?, success bool, allowTurnless bool,
                                occurrence string?) bool ->
            (occurrence == nil || call.Occurrence == occurrence) && (!success || call.Call.PrecomputedFailure == nil) &&
            (turnId == nil || call.TurnId == turnId || (allowTurnless && call.TurnId == nil)) &&
            (interactionId == nil || call.InteractionId == nil || call.InteractionId == interactionId)

        private func SamePhase(first PendingToolCall, other PendingToolCall) bool ->
            first.Phase != nil && object.ReferenceEquals(first.Phase, other.Phase)

        private func OneTurnOccurrence(calls []PendingToolCall) bool {
            let first = calls[0]
            var occurrence = first.TurnOccurrence
            var interaction = first.InteractionId
            for i in 1 ... calls.Length {
                let call = calls[i]
                if (occurrence != nil && call.TurnOccurrence != nil && !object.ReferenceEquals(occurrence, call.TurnOccurrence)) ||
                    (interaction != nil && call.InteractionId != nil && interaction != call.InteractionId) {
                    return false
                }
                occurrence = occurrence ?? call.TurnOccurrence
                interaction = interaction ?? call.InteractionId
                if SamePhase(first, call) ||
                    (first.TurnOccurrence != nil && object.ReferenceEquals(first.TurnOccurrence, call.TurnOccurrence)) ||
                    (first.InteractionId != nil && first.InteractionId == call.InteractionId) { continue }
                return false
            }
            return true
        }

        private func InteractionOccurrences(calls []PendingToolCall, success bool, strict bool) ([]PendingToolCall)? {
            let first = calls[0]
            // An unscoped occurrence may belong to this interaction too.
            if first.InteractionId == nil { return nil }
            if calls.Length == 1 { return calls }
            for i in 1 ... calls.Length {
                if calls[i].InteractionId == nil || !SamePhase(first, calls[i]) { return nil }
            }
            var failure PendingToolCall? = nil
            if !success {
                for call in calls {
                    if call.Call.PrecomputedFailure == nil { continue }
                    if failure != nil { return nil }
                    failure = call
                }
            }
            if failure != nil { return []PendingToolCall{failure} }
            return if strict { nil } else { calls }
        }

        private func Eligible(call PendingToolCall, result PendingToolCompletion) bool -> result.Candidates.Contains(call.Call)

        // The result may be published again after reassignment; use its arrival boundary, not its current location.
        private func BindResult(call PendingToolCall, result PendingToolCompletion) CanonicalMessage ->
            result.Result with { PairedCall = call.Call, CrossedUserBoundary = result.UserBoundary != call.UserBoundary }

        private func UniformFifo(calls []PendingToolCall, completions []PendingToolCompletion, ref scans int64) bool {
            let first = completions[0]
            if first.TurnId != nil { return false }
            if !first.Success && !first.CrossesTurns &&
                calls.Any(call -> call.TurnId != nil && call.Call.PrecomputedFailure != nil) { return false }
            // Each candidate set is a subset of these calls, so equal counts mean full coverage.
            for result in completions {
                scans++
                if result.TurnId != nil || result.Success != first.Success || result.CrossesTurns != first.CrossesTurns ||
                    result.Candidates.Count != calls.Length { return false }
            }
            return true
        }

        private func ResolveUniform(calls []PendingToolCall, completions []PendingToolCompletion, history ImmutableList[CanonicalMessage],
                                    otherUnanswered bool, ref scans int64) (ImmutableList[PendingToolGroup], ImmutableList[CanonicalMessage]) {
            let count = Math.Min(calls.Length, completions.Length)
            let published = ImmutableList.CreateBuilder[CanonicalMessage]()
            for i in 0 ... count { published.Add(BindResult(calls[i], completions[i])) }
            scans += count
            let messages = published.ToImmutable()
            let chat = history.AddRange(messages)
            let first = completions[0]
            if count == calls.Length && calls.All(call -> call.TurnId == calls[0].TurnId) &&
                (!otherUnanswered || !first.CrossesTurns) { return (ImmutableList[PendingToolGroup].Empty, chat) }

            let retained = completions.Take(count).Select(result ->
                if object.ReferenceEquals(result.Candidates, first.Candidates) { result }
                else { result with { Candidates = first.Candidates } }).ToImmutableList()
            return (ImmutableList.Create(PendingToolGroup(calls.ToImmutableList(), retained, messages)), chat)
        }

        private func Resolve(calls []PendingToolCall, completions []PendingToolCompletion, history ImmutableList[CanonicalMessage],
                              otherUnanswered bool, ref scans int64) (ImmutableList[PendingToolGroup], ImmutableList[CanonicalMessage]) {
            if UniformFifo(calls, completions, ref scans) {
                return ResolveUniform(calls, completions, history, otherUnanswered, ref scans)
            }
            let assigned = GC.AllocateArray[int32](calls.Length)
            let used = GC.AllocateArray[bool](completions.Length)
            let exact = GC.AllocateArray[bool](calls.Length)
            for j in 0 ... completions.Length {
                let result = completions[j]
                if result.TurnId == nil { continue }
                let i = ExactOccurrence(calls, assigned, result, ref scans)
                if i >= 0 {
                    assigned[i] = j + 1
                    used[j] = true
                    exact[i] = true
                }
            }

            var needed = Maximum(calls, completions, assigned, used, 0, ref scans)
            // Infer precomputed-failure priority without finalizing an untagged match.
            for j in 0 ... completions.Length {
                let result = completions[j]
                if needed == 0 { break }
                if result.TurnId != nil || result.Success || result.CrossesTurns { continue }
                for i in 0 ... calls.Length {
                    scans++
                    let call = calls[i]
                    if assigned[i] != 0 || call.TurnId == nil || call.Call.PrecomputedFailure == nil || !Eligible(call, result) {
                        continue
                    }
                    assigned[i] = j + 1
                    used[j] = true
                    if needed == 1 || Maximum(calls, completions, assigned, used, 0, ref scans) == needed - 1 {
                        needed--
                        break
                    }
                    assigned[i] = 0
                    used[j] = false
                }
            }
            // Fix the earliest compatible pair only if the remaining graph can still reach the maximum.
            for i in 0 ... calls.Length {
                if assigned[i] != 0 || needed == 0 { continue }
                for j in 0 ... completions.Length {
                    scans++
                    if used[j] || !Eligible(calls[i], completions[j]) { continue }
                    used[j] = true
                    if needed == 1 || Maximum(calls, completions, assigned, used, i + 1, ref scans) == needed - 1 {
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
                let result = BindResult(calls[i], completions[j])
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
            let retained = Dictionary[(string?, bool, bool, string), int32]()
            for result in group.Completions {
                let eligible = group.Calls.Where(call -> Eligible(call, result)).ToArray()
                let key = (result.TurnId, result.Success, result.CrossesTurns, string.Join(",", eligible.Select(call -> call.IssuedAt)))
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

        private func ExactOccurrence(calls []PendingToolCall, assigned []int32, result PendingToolCompletion, ref scans int64) int32 {
            var first = -1
            for i in 0 ... calls.Length {
                scans++
                let call = calls[i]
                if assigned[i] != 0 || call.TurnId != result.TurnId || !Eligible(call, result) { continue }
                // A known turn emits its precomputed failures before executable results.
                if result.Success || call.Call.PrecomputedFailure != nil { return i }
                if first < 0 { first = i }
            }
            return first
        }

        private func Maximum(calls []PendingToolCall, completions []PendingToolCompletion, assigned []int32, used []bool, start int32,
                             ref scans int64) int32 {
            if start >= calls.Length { return 0 }
            let owners = GC.AllocateArray[int32](completions.Length)
            var count = 0
            for i in start ... calls.Length {
                if assigned[i] == 0 && Augment(calls, completions, used, owners, GC.AllocateArray[bool](completions.Length), i, ref scans) {
                    count++
                }
            }
            return count
        }

        private func Augment(calls []PendingToolCall, completions []PendingToolCompletion, used []bool,
                             owners []int32, visited []bool, i int32, ref scans int64) bool {
            for j in 0 ... completions.Length {
                scans++
                if used[j] || visited[j] || !Eligible(calls[i], completions[j]) { continue }
                visited[j] = true
                if owners[j] == 0 || Augment(calls, completions, used, owners, visited, owners[j] - 1, ref scans) {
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
