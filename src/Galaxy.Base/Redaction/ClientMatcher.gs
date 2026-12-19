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
    internal let Paths []ClientPath = []ClientPath{ClientPath(), ClientPath()}

    internal init(shard ClientShard) {
        Start = shard.Start
        Count = shard.Count
    }
}

internal data struct ClientUnit(Character char, Start int64)
internal data struct ClientProvenance(Shard int32, State int32, Start int64)

// Until the two parsers rejoin, the alternate history is an optional run of
// backslash pairs followed by at most the literal remainder of one escape.
internal class ClientForkHistory {
    private var basePosition int64 = 0
    private var slashes int64 = 0
    private var firstSlash int64 = 0
    private let tail List[ClientUnit] = List[ClientUnit](6)

    internal func Clear(position int64) {
        basePosition = position
        slashes = 0
        tail.Clear()
    }

    internal func Append(c char, offset int64) {
        if c == '\\' && tail.Count == 0 && (slashes == 0 || offset == firstSlash + 2 * slashes) {
            if slashes == 0 {
                firstSlash = offset
            }
            slashes++
        } else {
            tail.Add(ClientUnit(c, offset))
        }
    }

    internal func UnitAt(position int64) ClientUnit {
        let i = position - basePosition
        return if i < slashes { ClientUnit('\\', firstSlash + 2 * i) } else { tail[int32(i - slashes)] }
    }
}

internal class ClientEscapeLane {
    internal let History ClientForkHistory = ClientForkHistory()
    internal var Paths List[ClientPath] = List[ClientPath]()
    internal var Join int64 = -1
    internal var Shift int64 = 0

    internal func UnitAt(position int64, primary ClientEscapeView) ClientUnit {
        if Join >= 0 && position >= Join {
            return ClientUnit(primary.At(position), primary.StartAt(position))
        }
        return History.UnitAt(position + Shift)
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
    internal var Character char = char(0)
    internal let Activation List[int64] = List[int64]()
    internal var History ClientForkHistory? = nil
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
        if let history = History {
            history.Append(c, offset)
        } else {
            let slot = Slot(Position)
            starts[slot] = offset
            chars[slot] = c
        }
        Position++
        Character = c
        return true
    }

    internal func Open(offset int64) {
        escape = 1
        start = offset
        PendingStart = offset
    }

    internal func Restart(history ClientForkHistory) {
        escape = 0
        PendingStart = -1
        Position = 0
        History = history
    }

    internal func Feed(c char, offset int64) bool {
        Reset = false
        if escape == 1 {
            escape = 0
            PendingStart = -1
            switch c {
                case '"' or '\\' or '/' { return Emit(c, start) }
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
            History?.Clear(Position)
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
    private var cursors List[ClientCursor] = List[ClientCursor]()
    private let rawActivation List[int64] = List[int64]()
    private var decoded ClientEscapeView = ClientEscapeView()
    private let alternate ClientEscapeView = ClientEscapeView()
    private var fork ClientEscapeLane? = nil
    private let joined List[ClientEscapeLane] = List[ClientEscapeLane]()
    private let spare Stack[ClientEscapeLane] = Stack[ClientEscapeLane]()
    private let transitions Dictionary[int64, int32] = Dictionary[int64, int32]()
    private let provenance HashSet[ClientProvenance] = HashSet[ClientProvenance]()
    private var count int32 = 0
    private var steps int64 = 0
    private var visits int64 = 0
    internal prop Steps int64 -> steps
    internal prop OutputVisits int64 -> visits
    internal prop Capacity int32 -> decoded.Capacity
    internal prop CursorCount int32 -> cursors.Count
    internal prop EscapeLanes int32 -> joined.Count + (if fork == nil { 0 } else { 1 })
    internal var SourceLength int32 = 0

    internal func Clear() {
        cursors.Clear()
        rawActivation.Clear()
        decoded = ClientEscapeView()
        alternate.History = nil
        fork = nil
        joined.Clear()
        spare.Clear()
        transitions.Clear()
        provenance.Clear()
        count = 0
    }

    internal func Prepare(matcher ClientMatcher, accepted int64 = 0, pending StringBuilder? = nil,
            maxLength int32 = int32.MaxValue) {
        if matcher.Count == count {
            return
        }
        while rawActivation.Count < matcher.Count {
            rawActivation.Add(accepted)
        }
        let decodedStart = decoded.Position + (if decoded.PendingStart >= 0 { 1L } else { 0L })
        while decoded.Activation.Count < matcher.Count {
            decoded.Activation.Add(decodedStart)
        }
        count = matcher.Count
        decoded.Reserve(Math.Min(maxLength, matcher.Longest))
        if let lane = fork {
            MigrateLane(matcher, lane, alternate.Position)
        }
        for lane in joined {
            MigrateLane(matcher, lane, decoded.Position)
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
                next.Add(cursor)
            }
        }
        cursors = next
    }

    private func MigrateLane(matcher ClientMatcher, lane ClientEscapeLane, end int64) {
        let paths = List[ClientPath](matcher.Shards.Length)
        for shard in matcher.Shards {
            var sharedPath ClientPath? = nil
            var depth = 0
            var anchor = 0
            for i in 0 ... cursors.Count {
                let old = cursors[i]
                let source = lane.Paths[i]
                if old.Start == shard.Start && old.Count == shard.Count {
                    sharedPath = source
                    break
                }
                if old.Start >= shard.Start && old.Start < shard.Start + shard.Count && source.Depth > depth {
                    depth = source.Depth
                    anchor = source.Anchor
                }
            }
            if let same = sharedPath {
                paths.Add(same)
            } else {
                let path = ClientPath()
                if depth != 0 {
                    path.State = shard.Index.Waypoint(anchor, depth)
                    var position = end - depth % ClientShardIndex.Checkpoint
                    while position < end {
                        path.State = shard.Index.Step(path.State, lane.UnitAt(position, decoded).Character, ref steps)
                        position++
                    }
                    path.Depth = shard.Index.Depth(path.State)
                }
                paths.Add(path)
            }
        }
        lane.Paths = paths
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
        if let lane = fork {
            SaveLaneAnchors(matcher, lane)
        }
        for lane in joined {
            SaveLaneAnchors(matcher, lane)
        }
    }

    private func SaveLaneAnchors(matcher ClientMatcher, lane ClientEscapeLane) {
        for i in 0 ... lane.Paths.Count {
            let path = lane.Paths[i]
            if path.Depth != 0 {
                path.Anchor = matcher.Shards[i].Index.Anchor(path.State)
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

    internal func Step(matcher ClientMatcher, c char, end int64) int32 {
        SourceLength = 0
        if count == 0 {
            return 0
        }
        // The root is implicit at every decoded boundary. Inside an escape
        // start a second parser at its first interior position; its later
        // literal boundaries likewise include the root.
        if fork == nil && decoded.PendingStart == end - 2 && decoded.PendingStart >= 0 {
            StartFork()
        }
        let emit = decoded.Feed(c, end - 1)
        var start = end
        for i in 0 ... cursors.Count {
            let cursor = cursors[i]
            let index = matcher.Shards[i].Index
            let raw = cursor.Paths[Raw]
            let old = raw.State
            raw.State = index.Step(old, c, ref steps)
            raw.Depth = index.Depth(raw.State)
            let rawLength = Hit(index, raw, end, rawActivation)
            SourceLength = Math.Max(SourceLength, rawLength)
            start = Math.Min(start, end - rawLength)
            start = Math.Min(start, Advance(index, cursor.Paths[Decoded], decoded, emit, c, old, raw.State, end))
        }
        var interior = end
        if decoded.Reset {
            for lane in joined {
                Recycle(lane)
            }
            joined.Clear()
        } else if emit && joined.Count != 0 {
            transitions.Clear()
            provenance.Clear()
            var keep = 0
            for i in 0 ... joined.Count {
                let lane = joined[i]
                interior = Math.Min(interior, AdvanceLane(matcher, lane, decoded.Character, decoded.Position, end, true))
                if Live(lane) {
                    joined[keep] = lane
                    keep++
                } else {
                    Recycle(lane)
                }
            }
            joined.RemoveRange(keep, joined.Count - keep)
        }
        if let lane = fork {
            let emitAlternate = alternate.Feed(c, end - 1)
            if alternate.Reset {
                for path in lane.Paths {
                    path.Reset()
                }
            }
            if emitAlternate {
                interior = Math.Min(interior, AdvanceLane(matcher, lane, alternate.Character, alternate.Position, end, false))
            }
            // Equal pending start means equal decoder phase and
            // accumulator: both consumed the same source since opening.
            if alternate.PendingStart == decoded.PendingStart {
                fork = nil
                alternate.History = nil
                if Live(lane) {
                    lane.Join = decoded.Position
                    lane.Shift = alternate.Position - lane.Join
                    joined.Add(lane)
                } else {
                    Recycle(lane)
                }
            }
        }
        SourceLength = Math.Max(SourceLength, int32(end - interior))
        return int32(end - Math.Min(start, interior))
    }

    private func StartFork() {
        let lane = if spare.Count == 0 { ClientEscapeLane() } else { spare.Pop() }
        lane.Join = -1
        lane.Shift = 0
        lane.History.Clear(0)
        while lane.Paths.Count < cursors.Count {
            lane.Paths.Add(ClientPath())
        }
        if lane.Paths.Count > cursors.Count {
            lane.Paths.RemoveRange(cursors.Count, lane.Paths.Count - cursors.Count)
        }
        alternate.Restart(lane.History)
        fork = lane
    }

    private func Recycle(lane ClientEscapeLane) {
        for path in lane.Paths {
            path.Reset()
        }
        // Reuse ordinary short forks without pinning a worst-case burst.
        if spare.Count < 4 {
            spare.Push(lane)
        }
    }

    private func Live(lane ClientEscapeLane) bool {
        for path in lane.Paths {
            if path.Depth != 0 {
                return true
            }
        }
        return false
    }

    private func AdvanceLane(matcher ClientMatcher, lane ClientEscapeLane, c char, position int64,
            end int64, sharedPhase bool) int64 {
        let sharedLength = if sharedPhase { position - lane.Join } else { 0L }
        var start = end
        for i in 0 ... lane.Paths.Count {
            let path = lane.Paths[i]
            if sharedPhase && path.State == 0 {
                continue
            }
            let index = matcher.Shards[i].Index
            if sharedPhase && joined.Count > 1 {
                // Identical states at the same decode boundary share a
                // transition, but must keep distinct source provenance.
                let key = (int64(i) << 32) | int64(path.State)
                if transitions.TryGetValue(key, out let next) {
                    path.State = next
                } else {
                    path.State = index.Step(path.State, c, ref steps)
                    transitions.Add(key, path.State)
                }
            } else {
                path.State = index.Step(path.State, c, ref steps)
            }
            if sharedPhase && joined.Count > 1 {
                let depth = index.Depth(path.State)
                if depth > sharedLength {
                    let source = lane.UnitAt(position - depth, decoded).Start
                    // Same state, boundary, and source start imply the same
                    // deterministic decoding, including every suffix offset.
                    if !provenance.Add(ClientProvenance(i, path.State, source)) {
                        path.Reset()
                        continue
                    }
                }
            }
            var output = index.Output(path.State)
            while output != 0 {
                let term = index.Term(output)
                let length = index.Depth(term.State)
                if length <= sharedLength {
                    break
                }
                visits++
                let source = lane.UnitAt(position - length, decoded).Start
                if source >= rawActivation[term.Owner] {
                    start = Math.Min(start, source)
                    break
                }
                output = index.Suffix(output)
            }
            path.State = index.LivePrefix(path.State)
            path.Depth = index.Depth(path.State)
            if sharedPhase && path.Depth <= sharedLength {
                // Every remaining suffix is already on the primary lane.
                path.Reset()
            }
        }
        return start
    }

    private func LaneTail(lane ClientEscapeLane, position int64, end int64) int32 {
        var depth = 0
        for path in lane.Paths {
            if path.Depth != 0 {
                let source = lane.UnitAt(position - path.Depth, decoded).Start
                depth = Math.Max(depth, int32(end - source))
            }
        }
        return depth
    }

    internal func Tail(end int64) int32 {
        var depth = if decoded.PendingStart < 0 { 0 } else { int32(end - decoded.PendingStart) }
        if let lane = fork {
            depth = Math.Max(depth, LaneTail(lane, alternate.Position, end))
            if alternate.PendingStart >= 0 {
                depth = Math.Max(depth, int32(end - alternate.PendingStart))
            }
        }
        for lane in joined {
            depth = Math.Max(depth, LaneTail(lane, decoded.Position, end))
        }
        for cursor in cursors {
            depth = Math.Max(depth, cursor.Paths[Raw].Depth)
            let live = cursor.Paths[Decoded].Depth
            if live != 0 {
                depth = Math.Max(depth, int32(end - decoded.StartAt(decoded.Position - live)))
            }
        }
        return depth
    }
}
