package Galaxy.Base.Redaction

import System
import System.Collections.Generic
import System.Text

internal data struct ClientForm(Text string, Id int32)
internal data struct ClientTerminal(State int32, Form int32) {
    internal prop Owner int32 -> Form / 2
}

// Preorder numbering makes the first child implicit. Only branches (at most
// one less than the number of spellings) need a sorted child list.
internal class ClientShardIndex {
    internal const BlockSize int32 = 128
    internal const Checkpoint int32 = 128
    private const FollowMask uint32 = (1U << 22) - 1U
    private const ChildFlag uint32 = 1U << 30
    private const BranchFlag uint32 = 1U << 31

    private let links []uint32
    private let labels []char
    private let depths []uint16
    private let outputs []uint16
    private let branches List[List[int32]] = List[List[int32]]()
    private let terminals List[ClientTerminal] = List[ClientTerminal](){ClientTerminal(0, 0)}
    private let ascii []int32 = [128]int32
    private let checkpoints List[[]int32]
    private let firstForm int32
    internal let Longest int32
    internal prop States int32 -> links.Length
    internal prop StateBytes int64 -> int64(links.Length) * 10L
    internal prop TerminalCount int32 -> terminals.Count

    internal init(forms List[ClientForm], firstOwner int32) {
        forms.Sort((a, b) -> string.CompareOrdinal(a.Text, b.Text))
        var previous = ""
        var size = 1
        var longest = 0
        for form in forms {
            size += form.Text.Length - SharedPrefix(previous, form.Text)
            longest = Math.Max(longest, form.Text.Length)
            previous = form.Text
        }
        Longest = longest
        links = [size]uint32
        labels = [size]char
        depths = [size]uint16
        outputs = [size]uint16
        firstForm = 2 * firstOwner
        checkpoints = List[[]int32](forms.Count)
        for _ in forms {
            checkpoints.Add([]int32{})
        }
        let path = [longest + 1]int32
        previous = ""
        var next = 1
        for form in forms {
            let prefix = SharedPrefix(previous, form.Text)
            for i in prefix ... form.Text.Length {
                AddChild(path[i], next)
                labels[next] = form.Text[i]
                depths[next] = uint16(i + 1)
                path[i + 1] = next
                next++
            }
            let terminal = path[form.Text.Length]
            let points = [form.Text.Length / Checkpoint + 1]int32
            for i in 1 ... points.Length {
                points[i] = path[i * Checkpoint]
            }
            checkpoints[form.Id - firstForm] = points
            let id = int32(outputs[terminal])
            if id == 0 {
                outputs[terminal] = uint16(terminals.Count)
                terminals.Add(ClientTerminal(terminal, form.Id))
            } else if form.Id < terminals[id].Form {
                terminals[id] = ClientTerminal(terminal, form.Id)
            }
            previous = form.Text
        }
        LinkFailures()
    }

    private func SharedPrefix(a string, b string) int32 {
        let end = Math.Min(a.Length, b.Length)
        var i = 0
        while i < end && a[i] == b[i] {
            i++
        }
        return i
    }

    private func AddChild(parent int32, child int32) {
        let link = links[parent]
        if (link & ChildFlag) == 0 {
            links[parent] = ChildFlag
        } else if (link & BranchFlag) == 0 {
            links[parent] = link | BranchFlag | (uint32(branches.Count) << 22)
            branches.Add(List[int32](){parent + 1, child})
        } else {
            Children(link).Add(child)
        }
    }

    private func Children(link uint32) List[int32] -> branches[int32((link >> 22) & 255U)]
    private func Failure(state int32) int32 -> int32(links[state] & FollowMask)
    internal func Depth(state int32) int32 -> int32(depths[state])
    internal func Output(state int32) int32 -> int32(outputs[state])
    internal func Term(id int32) ClientTerminal -> terminals[id]
    internal func Suffix(id int32) int32 -> Output(Failure(Term(id).State))
    internal func Waypoint(form int32, depth int32) int32 -> checkpoints[form - firstForm][depth / Checkpoint]

    internal func Anchor(state int32) int32 {
        // The first terminal at or after a preorder state is its descendant.
        var lo = 1
        var hi = terminals.Count
        while lo < hi {
            let mid = lo + (hi - lo) / 2
            if terminals[mid].State < state {
                lo = mid + 1
            } else {
                hi = mid
            }
        }
        return terminals[lo].Form
    }

    private func Child(state int32, c char) int32 {
        let link = links[state]
        if (link & ChildFlag) == 0 {
            return 0
        }
        if (link & BranchFlag) == 0 {
            return if labels[state + 1] == c { state + 1 } else { 0 }
        }
        let children = Children(link)
        var lo = 0
        var hi = children.Count
        while lo < hi {
            let mid = lo + (hi - lo) / 2
            let child = children[mid]
            if labels[child] == c {
                return child
            }
            if labels[child] < c {
                lo = mid + 1
            } else {
                hi = mid
            }
        }
        return 0
    }

    internal func Step(state int32, c char, ref steps int64) int32 {
        var current = state
        while current != 0 {
            steps++
            let child = Child(current, c)
            if child != 0 {
                return child
            }
            current = Failure(current)
        }
        steps++
        return if int32(c) < ascii.Length { ascii[int32(c)] } else { Child(0, c) }
    }

    private func Link(queue Queue[int32], parent int32, child int32) {
        if parent != 0 {
            var unused = 0L
            let failure = Step(Failure(parent), labels[child], ref unused)
            links[child] = links[child] | uint32(failure)
            if outputs[child] == 0 {
                outputs[child] = outputs[failure]
            }
        }
        queue.Enqueue(child)
    }

    private func LinkFailures() {
        for i in 0 ... ascii.Length {
            ascii[i] = Child(0, char(i))
        }
        let queue = Queue[int32]()
        queue.Enqueue(0)
        while queue.Count != 0 {
            let parent = queue.Dequeue()
            let link = links[parent]
            if (link & BranchFlag) != 0 {
                for child in Children(link) {
                    Link(queue, parent, child)
                }
            } else if (link & ChildFlag) != 0 {
                Link(queue, parent, parent + 1)
            }
        }
    }
}

internal data class ClientShard(Start int32, Count int32, Index ClientShardIndex)
internal data class ClientMatcher(Shards []ClientShard, Count int32, Longest int32)

// A merged shard can include suffixes that were not registered at the first
// character. Blocks cache the earliest eligible end of 2^k output links.
internal class ClientOutputGate {
    private let jumps List[[]int32] = List[[]int32]()
    private let earliest List[[]int64] = List[[]int64]()

    internal init(index ClientShardIndex, activation List[int64]) {
        let size = index.TerminalCount
        let next = [size]int32
        let deadlines = [size]int64
        deadlines[0] = int64.MaxValue
        for id in 1 ... size {
            let term = index.Term(id)
            next[id] = index.Suffix(id)
            deadlines[id] = activation[term.Owner] + index.Depth(term.State)
        }
        jumps.Add(next)
        earliest.Add(deadlines)
        var width = 2
        while width < size {
            let prev = jumps[jumps.Count - 1]
            let minimum = earliest[earliest.Count - 1]
            let jump = [size]int32
            let eligible = [size]int64
            eligible[0] = int64.MaxValue
            for id in 1 ... size {
                jump[id] = prev[prev[id]]
                eligible[id] = Math.Min(minimum[id], minimum[prev[id]])
            }
            jumps.Add(jump)
            earliest.Add(eligible)
            width *= 2
        }
    }

    internal func Find(first int32, end int64, ref visits int64) int32 {
        var id = first
        var level = jumps.Count - 1
        while id != 0 && level >= 0 {
            visits++
            if earliest[level][id] > end {
                id = jumps[level][id]
            }
            level--
        }
        return id
    }
}

internal class ClientPath {
    internal var State int32 = 0
    internal var Depth int32 = 0
    internal var Anchor int32 = 0
    internal var Gate ClientOutputGate? = nil
    internal var GateOwners int32 = 0
    internal var PreviousRaw int32 = 0
}

internal class ClientCursor {
    internal let Start int32
    internal let Count int32
    internal let Paths []ClientPath = []ClientPath{ClientPath(), ClientPath(), ClientPath()}

    internal init(shard ClientShard) {
        Start = shard.Start
        Count = shard.Count
    }
}

internal data struct EscapeUnit(Character char, Start int64, End int64)

// Each round receives units already mapped to the original input. Buffer only
// an unfinished escape so malformed escapes can be emitted unchanged.
internal class EscapeDecoder {
    internal const MaxEscapeLength int32 = 6
    private let pending []EscapeUnit = [MaxEscapeLength]EscapeUnit
    internal let Output []EscapeUnit = [MaxEscapeLength]EscapeUnit
    internal var Count int32 = 0
    private var held int32 = 0
    private var value int32 = 0
    internal prop PendingStart int64 -> if held == 0 { int64.MaxValue } else { pending[0].Start }

    internal func Finish() {
        Count = held
        for i in 0 ... held {
            Output[i] = pending[i]
        }
        held = 0
    }

    private func Emit(c char, end int64) {
        Output[0] = EscapeUnit(c, pending[0].Start, end)
        Count = 1
        held = 0
    }

    internal func Feed(unit EscapeUnit) {
        Count = 0
        let c = unit.Character
        if held == 1 {
            if c == 'u' {
                pending[held] = unit
                held++
                value = 0
                return
            }
            let decoded = switch c {
                case '\\' or '"' or '/': c
                case 'b': char(8)
                case 'f': char(12)
                case 'n': '\n'
                case 'r': '\r'
                case 't': '\t'
                default: char(0)
            }
            if decoded != char(0) {
                Emit(decoded, unit.End)
                return
            }
        } else if held > 1 {
            let digit = if c >= '0' && c <= '9' { int32(c) - int32('0') }
                else if c >= 'a' && c <= 'f' { int32(c) - int32('a') + 10 }
                else if c >= 'A' && c <= 'F' { int32(c) - int32('A') + 10 } else { -1 }
            if digit >= 0 {
                value = (value << 4) + digit
                if held == MaxEscapeLength - 1 {
                    Emit(char(value), unit.End)
                } else {
                    pending[held] = unit
                    held++
                }
                return
            }
        }
        Finish()
        if c == '\\' {
            pending[0] = unit
            held = 1
        } else {
            Output[Count] = unit
            Count++
        }
    }
}

internal class DecodedView {
    private var chars []char = []char{}
    private var starts []int64 = []int64{}
    internal let Decoder EscapeDecoder = EscapeDecoder()
    internal var Position int64 = 0
    internal let Activation List[int64] = List[int64]()
    internal var ResolvedOwners int32 = 0
    internal prop Capacity int32 -> chars.Length

    private func Slot(offset int64) int32 -> int32(offset & int64(chars.Length - 1))
    internal func StartAt(position int64) int64 -> starts[Slot(position)]
    internal func At(position int64) char -> chars[Slot(position)]

    internal func Reserve(length int32) {
        if chars.Length >= length {
            return
        }
        var capacity = 1
        while capacity < length {
            capacity *= 2
        }
        let nextChars = [capacity]char
        let nextStarts = [capacity]int64
        if chars.Length != 0 {
            var i = Math.Max(0L, Position - chars.Length)
            while i < Position {
                let next = int32(i & int64(capacity - 1))
                nextChars[next] = At(i)
                nextStarts[next] = StartAt(i)
                i++
            }
        }
        chars = nextChars
        starts = nextStarts
    }

    internal func Emit(unit EscapeUnit, sourceActivation List[int64]) {
        // A pending escape may collapse to one unit or emit several literal
        // units. Set the activation at the first unit actually owned.
        while ResolvedOwners < sourceActivation.Count && sourceActivation[ResolvedOwners] <= unit.Start {
            Activation[ResolvedOwners] = Position
            ResolvedOwners++
        }
        if Capacity != 0 {
            let slot = Slot(Position)
            starts[slot] = unit.Start
            chars[slot] = unit.Character
        }
        Position++
    }
}

internal class LiteralCursor {
    internal let Index PrefixIndex
    internal let ActivatedAt int64
    internal let States []int32 = [3]int32
    internal let Starts []int64 = []int64{int64.MaxValue, int64.MaxValue, int64.MaxValue}
    internal var RetiredAt int64 = int64.MaxValue

    internal init(index PrefixIndex, activatedAt int64) {
        Index = index
        ActivatedAt = activatedAt
    }
}

internal data struct RegisteredMatch(Start int64, End int64)

internal class RegisteredScan {
    // Each pending escape can delay an end by at most five input units.
    // Round one can also expand each round-two input unit to six source units.
    internal const RecentEnds int32 = EscapeDecoder.MaxEscapeLength * EscapeDecoder.MaxEscapeLength
    private const Raw int32 = 0
    private const Decoded int32 = 1
    private const Second int32 = 2
    private var cursors List[ClientCursor] = List[ClientCursor]()
    private let rawActivation List[int64] = List[int64]()
    private var decoded DecodedView = DecodedView()
    private var second DecodedView = DecodedView()
    private let rotating List[LiteralCursor] = List[LiteralCursor]()
    private var active LiteralCursor? = nil
    private var literalSteps int64 = 0
    private let hits List[RegisteredMatch] = List[RegisteredMatch]()
    private var count int32 = 0
    private var steps int64 = 0
    private var visits int64 = 0
    internal prop Steps int64 -> steps
    internal prop OutputVisits int64 -> visits
    internal prop Capacity int32 -> decoded.Capacity
    internal prop CursorCount int32 -> cursors.Count
    internal prop LiteralSteps int64 -> literalSteps
    internal var RawLength int32 = 0
    internal prop HasPending bool -> decoded.Decoder.PendingStart != int64.MaxValue ||
        second.Decoder.PendingStart != int64.MaxValue

    internal func Clear() {
        cursors.Clear()
        rawActivation.Clear()
        decoded = DecodedView()
        second = DecodedView()
        rotating.Clear()
        active = nil
        hits.Clear()
        count = 0
    }

    internal func Prepare(snapshot MatcherSnapshot, accepted int64 = 0, pending StringBuilder? = nil,
            maxLength int32 = int32.MaxValue) {
        if active?.Index != snapshot.Rotating {
            if let cursor = active {
                cursor.RetiredAt = accepted
            }
            active = nil
            if snapshot.Rotating.Longest != 0 {
                let cursor = LiteralCursor(snapshot.Rotating, accepted)
                rotating.Add(cursor)
                active = cursor
            }
        }
        PrepareClient(snapshot.Client, accepted, pending)
        var longest = snapshot.Client.Longest
        for cursor in rotating {
            longest = Math.Max(longest, cursor.Index.Longest)
        }
        let reserve = Math.Min(maxLength, longest)
        decoded.Reserve(reserve)
        second.Reserve(reserve)
        Retire()
    }

    private func PrepareClient(matcher ClientMatcher, accepted int64, pending StringBuilder?) {
        if matcher.Count == count {
            return
        }
        while rawActivation.Count < matcher.Count {
            rawActivation.Add(accepted)
            decoded.Activation.Add(int64.MaxValue / 2)
            second.Activation.Add(int64.MaxValue / 2)
        }
        count = matcher.Count
        let next = List[ClientCursor]()
        for shard in matcher.Shards {
            var sharedCursor ClientCursor? = nil
            let cursor = ClientCursor(shard)
            for old in cursors {
                if old.Start == shard.Start && old.Count == shard.Count {
                    sharedCursor = old
                    break
                }
                if old.Start >= shard.Start && old.Start < shard.Start + shard.Count {
                    for lane in 0 ... cursor.Paths.Length {
                        let source = old.Paths[lane]
                        let target = cursor.Paths[lane]
                        if source.Depth > target.Depth {
                            target.Depth = source.Depth
                            target.Anchor = source.Anchor
                        }
                    }
                }
            }
            if let same = sharedCursor {
                next.Add(same)
            } else {
                // Map each live prefix through a surviving spelling. Replay
                // only the part after its last checkpoint, not the full tail.
                let raw = cursor.Paths[Raw]
                if raw.Depth != 0 && pending != nil {
                    raw.State = shard.Index.Waypoint(raw.Anchor, raw.Depth)
                    for i in pending.Length - raw.Depth % ClientShardIndex.Checkpoint ... pending.Length {
                        raw.State = shard.Index.Step(raw.State, pending[i], ref steps)
                    }
                }
                raw.Depth = shard.Index.Depth(raw.State)
                Migrate(shard.Index, cursor.Paths[Decoded], decoded)
                Migrate(shard.Index, cursor.Paths[Second], second)
                next.Add(cursor)
            }
        }
        cursors = next
    }

    private func Migrate(index ClientShardIndex, path ClientPath, view DecodedView) {
        if path.Depth != 0 {
            path.State = index.Waypoint(path.Anchor, path.Depth)
            var position = view.Position - path.Depth % ClientShardIndex.Checkpoint
            while position < view.Position {
                path.State = index.Step(path.State, view.At(position), ref steps)
                position++
            }
            path.Depth = index.Depth(path.State)
        }
    }

    internal func SaveAnchors(matcher ClientMatcher) {
        for i in 0 ... cursors.Count {
            let cursor = cursors[i]
            let index = matcher.Shards[i].Index
            for path in cursor.Paths {
                if path.Depth != 0 {
                    path.Anchor = index.Anchor(path.State)
                }
            }
        }
    }

    private func Hit(index ClientShardIndex, path ClientPath, end int64, activation List[int64],
            owners int32) int32 {
        let hit = index.Output(path.State)
        if hit == 0 {
            return 0
        }
        let term = index.Term(hit)
        let length = index.Depth(term.State)
        visits++
        if end - length >= activation[term.Owner] {
            return length
        }
        var gate = path.Gate
        if gate == nil || path.GateOwners != owners {
            gate = ClientOutputGate(index, activation)
            path.Gate = gate
            path.GateOwners = owners
        }
        let eligible = gate.Find(hit, end, ref visits)
        return index.Depth(index.Term(eligible).State)
    }

    private func StepRaw(matcher ClientMatcher, c char, end int64) int32 {
        var longest = 0
        for i in 0 ... cursors.Count {
            let cursor = cursors[i]
            let index = matcher.Shards[i].Index
            let raw = cursor.Paths[Raw]
            raw.PreviousRaw = raw.State
            raw.State = index.Step(raw.State, c, ref steps)
            raw.Depth = index.Depth(raw.State)
            longest = Math.Max(longest, Hit(index, raw, end, rawActivation, count))
        }
        return longest
    }

    private func Advance(matcher ClientMatcher, view DecodedView, lane int32, unit EscapeUnit, reuseRaw bool) {
        view.Emit(unit, rawActivation)
        var start = unit.End
        for i in 0 ... cursors.Count {
            let cursor = cursors[i]
            let index = matcher.Shards[i].Index
            let path = cursor.Paths[lane]
            let raw = cursor.Paths[Raw]
            let sameStep = reuseRaw && path.State == raw.PreviousRaw
            path.State = if sameStep { raw.State }
                else { index.Step(path.State, unit.Character, ref steps) }
            path.Depth = index.Depth(path.State)
            // If the whole prefix is unchanged, every suffix has the same
            // source start and activation as in the raw scan.
            if sameStep && (path.Depth == 0 || view.StartAt(view.Position - path.Depth) == unit.End - path.Depth) {
                continue
            }
            let length = Hit(index, path, view.Position, view.Activation, view.ResolvedOwners)
            if length != 0 {
                start = Math.Min(start, view.StartAt(view.Position - length))
            }
        }
        start = Math.Min(start, AdvanceRotating(unit, view, lane))
        Mask(start, unit.End)
    }

    private func AdvanceRotating(unit EscapeUnit, view DecodedView?, lane int32) int64 {
        var start = unit.End
        for cursor in rotating {
            if unit.Start < cursor.ActivatedAt {
                continue
            }
            if lane == Raw {
                literalSteps++
            }
            let index = cursor.Index
            let state = index.Step(cursor.States[lane], unit.Character)
            cursor.States[lane] = state
            let depth = index.Depth(state)
            let position = view?.Position ?? unit.End
            let origin = if depth == 0 { int64.MaxValue }
                else if let history = view { history.StartAt(position - depth) } else { position - depth }
            cursor.Starts[lane] = origin
            let length = index.Hit(state)
            if length != 0 {
                let hit = if let history = view { history.StartAt(position - length) } else { position - length }
                if hit < cursor.RetiredAt {
                    start = Math.Min(start, hit)
                }
            }
        }
        return start
    }

    private func Mask(start int64, end int64) {
        if start >= end { return }
        // A malformed escape can release a small batch with older ends.
        for i in 0 ... hits.Count {
            if hits[i].End == end {
                hits[i] = RegisteredMatch(Math.Min(start, hits[i].Start), end)
                return
            }
        }
        hits.Add(RegisteredMatch(start, end))
    }

    private func FeedSecond(matcher ClientMatcher, reuseRaw bool) {
        for i in 0 ... second.Decoder.Count {
            Advance(matcher, second, Second, second.Decoder.Output[i], reuseRaw)
        }
    }

    private func FeedDecoded(matcher ClientMatcher, raw EscapeUnit) {
        for i in 0 ... decoded.Decoder.Count {
            let unit = decoded.Decoder.Output[i]
            Advance(matcher, decoded, Decoded, unit, unit == raw)
            second.Decoder.Feed(unit)
            let unchanged = second.Decoder.Count == 1 && second.Decoder.Output[0] == raw
            FeedSecond(matcher, unchanged)
        }
    }

    internal func Step(matcher ClientMatcher, c char, end int64) List[RegisteredMatch] {
        hits.Clear()
        let raw = EscapeUnit(c, end - 1, end)
        var start = end - StepRaw(matcher, c, end)
        start = Math.Min(start, AdvanceRotating(raw, nil, Raw))
        RawLength = int32(end - start)
        Mask(start, end)
        decoded.Decoder.Feed(raw)
        FeedDecoded(matcher, raw)
        Retire()
        return hits
    }

    internal func Finish(matcher ClientMatcher) List[RegisteredMatch] {
        hits.Clear()
        decoded.Decoder.Finish()
        FeedDecoded(matcher, EscapeUnit(char(0), -1, -1))
        second.Decoder.Finish()
        FeedSecond(matcher, false)
        return hits
    }

    private func Retire() {
        let pending = Math.Min(decoded.Decoder.PendingStart, second.Decoder.PendingStart)
        var i = rotating.Count - 1
        while i >= 0 {
            let cursor = rotating[i]
            if cursor.RetiredAt != int64.MaxValue && pending >= cursor.RetiredAt &&
                    cursor.Starts[Raw] >= cursor.RetiredAt && cursor.Starts[Decoded] >= cursor.RetiredAt &&
                    cursor.Starts[Second] >= cursor.RetiredAt {
                rotating.RemoveAt(i)
            }
            i--
        }
    }

    private func ViewTail(view DecodedView, lane int32, end int64) int32 {
        var depth = if view.Decoder.PendingStart == int64.MaxValue { 0 }
            else { int32(end - view.Decoder.PendingStart) }
        for cursor in cursors {
            let live = cursor.Paths[lane].Depth
            if live != 0 {
                depth = Math.Max(depth, int32(end - view.StartAt(view.Position - live)))
            }
        }
        return depth
    }

    internal func Tail(end int64) int32 {
        var depth = Math.Max(ViewTail(decoded, Decoded, end), ViewTail(second, Second, end))
        for cursor in cursors {
            depth = Math.Max(depth, cursor.Paths[Raw].Depth)
        }
        for cursor in rotating {
            for start in cursor.Starts {
                if start != int64.MaxValue && start < cursor.RetiredAt {
                    depth = Math.Max(depth, int32(end - start))
                }
            }
        }
        return depth
    }
}
