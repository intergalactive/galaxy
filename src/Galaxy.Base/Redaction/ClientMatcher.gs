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

    internal func LivePrefix(state int32) int32 {
        var current = state
        while current != 0 && (links[current] & ChildFlag) == 0 {
            current = Failure(current)
        }
        return current
    }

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

    internal func Reset() {
        State = 0
        Depth = 0
    }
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

// Map decoded code units to original offsets, including partial escaped
// prefixes across writes. Invalid escapes break the decoded view, not raw.
internal class ClientEscapeView {
    private var chars []char = []char{}
    private var starts []int64 = []int64{}
    private var escape int32 = 0
    private var value int32 = 0
    private var start int64 = 0
    internal var Position int64 = 0
    internal var PendingStart int64 = -1
    internal var Reset bool = false
    internal var PairedSlash bool = false
    internal var Character char = char(0)
    internal let Activation List[int64] = List[int64]()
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

    private func Emit(c char, offset int64) bool {
        let slot = Slot(Position)
        starts[slot] = offset
        chars[slot] = c
        Position++
        Character = c
        return true
    }

    internal func Open(offset int64) {
        escape = 1
        start = offset
        PendingStart = offset
    }

    internal func Feed(c char, offset int64) bool {
        Reset = false
        PairedSlash = false
        if escape == 1 {
            escape = 0
            PendingStart = -1
            switch c {
                case '\\' {
                    PairedSlash = true
                    return Emit(c, start)
                }
                case '"' or '/' { return Emit(c, start) }
                case 'b' { return Emit(char(8), start) }
                case 'f' { return Emit(char(12), start) }
                case 'n' { return Emit('\n', start) }
                case 'r' { return Emit('\r', start) }
                case 't' { return Emit('\t', start) }
                case 'u' {
                    escape = 5
                    value = 0
                    PendingStart = start
                    return false
                }
            }
            Reset = true
        } else if escape > 1 {
            let digit = if c >= '0' && c <= '9' { int32(c) - int32('0') }
                else if c >= 'a' && c <= 'f' { int32(c) - int32('a') + 10 }
                else if c >= 'A' && c <= 'F' { int32(c) - int32('A') + 10 } else { -1 }
            if digit >= 0 {
                value = (value << 4) + digit
                escape--
                if escape == 1 {
                    escape = 0
                    PendingStart = -1
                    return Emit(char(value), start)
                }
                return false
            }
            escape = 0
            PendingStart = -1
            Reset = true
        }
        if Reset {
            // Count a barrier for activation offsets captured mid-escape.
            Position++
        }
        if c == '\\' {
            Open(offset)
            return false
        }
        return Emit(c, offset)
    }
}

internal class ClientScan {
    private const Raw int32 = 0
    private const Decoded int32 = 1
    private const Alternate int32 = 2
    private var cursors List[ClientCursor] = List[ClientCursor]()
    private let rawActivation List[int64] = List[int64]()
    private var decoded ClientEscapeView = ClientEscapeView()
    private var alternate ClientEscapeView = ClientEscapeView()
    private var alternateActive bool = false
    private var alignedAt int64 = -1
    private var reserve int32 = 0
    private var count int32 = 0
    private var steps int64 = 0
    private var visits int64 = 0
    internal prop Steps int64 -> steps
    internal prop OutputVisits int64 -> visits
    internal prop Capacity int32 -> decoded.Capacity
    internal prop CursorCount int32 -> cursors.Count
    internal var MatchEnd int64 = 0

    internal func Clear() {
        cursors.Clear()
        rawActivation.Clear()
        decoded = ClientEscapeView()
        alternate = ClientEscapeView()
        alternateActive = false
        alignedAt = -1
        reserve = 0
        count = 0
    }

    private func RecordActivation(view ClientEscapeView, active bool, ownerCount int32) {
        let start = view.Position + (if active && view.PendingStart >= 0 { 1L } else { 0L })
        while view.Activation.Count < ownerCount {
            view.Activation.Add(start)
        }
    }

    internal func Prepare(matcher ClientMatcher, accepted int64 = 0, pending StringBuilder? = nil,
            maxLength int32 = int32.MaxValue) {
        if matcher.Count == count {
            return
        }
        while rawActivation.Count < matcher.Count {
            rawActivation.Add(accepted)
        }
        RecordActivation(decoded, true, matcher.Count)
        RecordActivation(alternate, alternateActive, matcher.Count)
        count = matcher.Count
        reserve = Math.Min(maxLength, matcher.Longest)
        decoded.Reserve(reserve)
        if alternateActive {
            alternate.Reserve(reserve)
        }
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
                Migrate(shard.Index, cursor.Paths[Alternate], alternate)
                next.Add(cursor)
            }
        }
        cursors = next
    }

    private func Migrate(index ClientShardIndex, path ClientPath, view ClientEscapeView) {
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

    private func Hit(index ClientShardIndex, path ClientPath, end int64, activation List[int64]) int32 {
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
        if gate == nil {
            gate = ClientOutputGate(index, activation)
            path.Gate = gate
        }
        let eligible = gate.Find(hit, end, ref visits)
        return index.Depth(index.Term(eligible).State)
    }

    private func Advance(index ClientShardIndex, path ClientPath, view ClientEscapeView, emit bool,
            c char, oldRaw int32, raw int32, end int64) int64 {
        if view.Reset {
            path.Reset()
        }
        if !emit {
            return end
        }
        path.State = if path.State == oldRaw && view.Character == c { raw }
            else { index.Step(path.State, view.Character, ref steps) }
        path.Depth = index.Depth(path.State)
        let length = Hit(index, path, view.Position, view.Activation)
        return if length == 0 { end } else { view.StartAt(view.Position - length) }
    }

    internal func Step(matcher ClientMatcher, c char, end int64, decode bool = true) int32 {
        MatchEnd = end
        if count == 0 {
            return 0
        }
        let emit = decode && decoded.Feed(c, end - 1)
        let hasAlternate = decode && alternateActive
        let emitAlternate = hasAlternate && alternate.Feed(c, end - 1)
        let fork = decode && decoded.PairedSlash && (!hasAlternate || alternate.PairedSlash)
        var distinct = end
        var start = end
        for i in 0 ... cursors.Count {
            let cursor = cursors[i]
            let index = matcher.Shards[i].Index
            let raw = cursor.Paths[Raw]
            let old = raw.State
            raw.State = index.Step(old, c, ref steps)
            raw.Depth = index.Depth(raw.State)
            start = Math.Min(start, end - Hit(index, raw, end, rawActivation))
            if decode {
                start = Math.Min(start, Advance(index, cursor.Paths[Decoded], decoded, emit, c, old, raw.State, end))
            }
            if hasAlternate {
                let path = cursor.Paths[Alternate]
                start = Math.Min(start, Advance(index, path, alternate, emitAlternate, c, old, raw.State, end))
                if emitAlternate {
                    // Completed leaf matches cannot require a third live alignment.
                    path.State = index.LivePrefix(path.State)
                    path.Depth = index.Depth(path.State)
                }
                if path.Depth != 0 {
                    let origin = alternate.StartAt(alternate.Position - path.Depth)
                    if alignedAt < 0 || origin < alignedAt {
                        distinct = Math.Min(distinct, origin)
                    }
                }
            }
        }
        if fork {
            if distinct < end {
                // A third live interpretation is possible at a later run.
                // Keep work bounded and cover every remaining byte of the
                // displaced prefix rather than silently dropping a match.
                start = Math.Min(start, distinct)
                MatchEnd = end + 6L * (matcher.Longest - 1)
            }
            ResetAlternate()
            alternate.Reserve(reserve)
            alternate.Open(end - 1)
            alternateActive = true
        } else if hasAlternate && decoded.PendingStart < 0 && alternate.PendingStart < 0 {
            // From this boundary the same source units feed both automata.
            if alignedAt < 0 {
                alignedAt = end
            }
            if distinct == end {
                ResetAlternate()
            }
        }
        return int32(end - start)
    }

    private func ResetAlternate() {
        alternateActive = false
        alignedAt = -1
        for cursor in cursors {
            cursor.Paths[Alternate].Reset()
        }
    }

    private func ViewTail(view ClientEscapeView, lane int32, end int64) int32 {
        var depth = if view.PendingStart < 0 { 0 } else { int32(end - view.PendingStart) }
        for cursor in cursors {
            let live = cursor.Paths[lane].Depth
            if live != 0 {
                depth = Math.Max(depth, int32(end - view.StartAt(view.Position - live)))
            }
        }
        return depth
    }

    internal func Tail(end int64) int32 {
        var depth = ViewTail(decoded, Decoded, end)
        if alternateActive {
            depth = Math.Max(depth, ViewTail(alternate, Alternate, end))
        }
        for cursor in cursors {
            depth = Math.Max(depth, cursor.Paths[Raw].Depth)
        }
        return depth
    }
}
