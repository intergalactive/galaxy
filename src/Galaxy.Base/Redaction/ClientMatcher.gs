package Galaxy.Base.Redaction

import System
import System.Collections.Generic

internal data struct ClientHash(First uint64, Second uint64) {
    shared {
        private const prime uint64 = (1UL << 61) - 1UL
        private let a uint64 = uint64(Random.Shared.NextInt64(2L, int64(prime)))
        private let b uint64 = uint64(Random.Shared.NextInt64(2L, int64(prime)))

        private func Reduce(value uint64) uint64 {
            return if value >= prime { value - prime } else { value }
        }

        private func Multiply(x uint64, y uint64) uint64 {
            let high = Math.BigMul(x, y, out let low)
            // Fold a 122-bit product using 2^61 == 1 modulo the prime.
            return Reduce((low & prime) + ((high << 3) | (low >> 61)))
        }

        internal func Power(length int32) ClientHash {
            var n = length
            var x = a
            var y = b
            var first = 1UL
            var second = 1UL
            while n != 0 {
                if (n & 1) != 0 {
                    first = Multiply(first, x)
                    second = Multiply(second, y)
                }
                x = Multiply(x, x)
                y = Multiply(y, y)
                n = n >> 1
            }
            return ClientHash(first, second)
        }
    }

    internal func Append(c char) ClientHash {
        let value = uint64(c) + 1UL
        return ClientHash(
            ClientHash.Reduce(ClientHash.Multiply(First, ClientHash.a) + value),
            ClientHash.Reduce(ClientHash.Multiply(Second, ClientHash.b) + value))
    }

    internal func Suffix(prefix ClientHash, power ClientHash) ClientHash {
        return ClientHash(
            ClientHash.Reduce(First + ClientHash.prime - ClientHash.Multiply(prefix.First, power.First)),
            ClientHash.Reduce(Second + ClientHash.prime - ClientHash.Multiply(prefix.Second, power.Second)))
    }
}

internal class ClientLiteral {
    internal let Text string
    internal let Hash ClientHash

    internal init(text string) {
        Text = text
        var hash = ClientHash(0UL, 0UL)
        for c in text {
            hash = hash.Append(c)
        }
        Hash = hash
    }

    internal func Period() int32 {
        let prefixes = [Text.Length]int32
        var prefix = 0
        for i in 1 ... Text.Length {
            while prefix != 0 && Text[prefix] != Text[i] {
                prefix = prefixes[prefix - 1]
            }
            if Text[prefix] == Text[i] {
                prefix++
            }
            prefixes[i] = prefix
        }
        return Text.Length - prefix
    }
}

internal data struct OwnedLiteral(Literal ClientLiteral, Owner int32)

internal class ClientLength {
    internal let Length int32
    internal let FirstOwner int32
    internal let Power ClientHash
    private let matches Dictionary[ClientHash, List[OwnedLiteral]] = Dictionary[ClientHash, List[OwnedLiteral]]()

    internal init(length int32, owner int32) {
        Length = length
        FirstOwner = owner
        Power = ClientHash.Power(length)
    }

    internal func Add(literal ClientLiteral, owner int32) {
        if matches.TryGetValue(literal.Hash, out let entries) {
            for entry in entries {
                if entry.Literal.Text == literal.Text {
                    return
                }
            }
            entries.Add(OwnedLiteral(literal, owner))
        } else {
            matches.Add(literal.Hash, List[OwnedLiteral](){OwnedLiteral(literal, owner)})
        }
    }

    internal func Hit(window ClientWindow, end int64, activation List[int64]?) bool {
        if matches.TryGetValue(window.Hash(Length, Power), out let entries) {
            for entry in entries {
                if (activation == nil || end - Length >= activation[entry.Owner]) && window.Verify(entry.Literal) {
                    return true
                }
            }
        }
        return false
    }
}

internal class ClientShardIndex {
    private let byLength Dictionary[int32, ClientLength] = Dictionary[int32, ClientLength]()
    internal let Groups List[ClientLength] = List[ClientLength]()
    private var longest int32 = 0
    internal prop Longest int32 -> longest

    internal func Add(literal ClientLiteral, owner int32) {
        let length = literal.Text.Length
        longest = Math.Max(longest, length)
        if byLength.TryGetValue(length, out let group) {
            group.Add(literal, owner)
        } else {
            let created = ClientLength(length, owner)
            created.Add(literal, owner)
            byLength.Add(length, created)
            Groups.Add(created)
        }
    }
}

internal data class ClientShard(Start int32, Count int32, Index ClientShardIndex)
internal data class ClientMatcher(Shards []ClientShard, Count int32, Longest int32)

// One bounded history per scan. Fingerprints select candidates, never matches.
internal class ClientWindow {
    private data struct Verified(End int64, Period int32)

    private var chars []char = []char{}
    private var hashes []ClientHash = []ClientHash{}
    private var position int64 = 0
    private let verified Dictionary[ClientLiteral, Verified] = Dictionary[ClientLiteral, Verified]()
    internal prop Capacity int32 -> chars.Length
    internal var Compared int64 = 0

    private func Slot(offset int64) int32 -> int32(offset & int64(chars.Length - 1))

    internal func Reserve(length int32) {
        if chars.Length > length {
            return
        }
        var capacity = 1
        while capacity <= length {
            capacity *= 2
        }
        let nextChars = [capacity]char
        let nextHashes = [capacity]ClientHash
        if chars.Length != 0 {
            var offset = Math.Max(0L, position - chars.Length + 1)
            while offset <= position {
                let old = Slot(offset)
                let next = int32(offset & int64(capacity - 1))
                nextChars[next] = chars[old]
                nextHashes[next] = hashes[old]
                offset++
            }
        }
        chars = nextChars
        hashes = nextHashes
    }

    internal func Append(c char) {
        let hash = hashes[Slot(position)].Append(c)
        position++
        let i = Slot(position)
        chars[i] = c
        hashes[i] = hash
    }

    internal func Hash(length int32, power ClientHash) ClientHash {
        return hashes[Slot(position)].Suffix(hashes[Slot(position - length)], power)
    }

    internal func Verify(literal ClientLiteral) bool {
        let text = literal.Text
        let start = position - text.Length
        var from = 0
        var period = 0
        if verified.TryGetValue(literal, out let previous) {
            period = previous.Period
            let shift = position - previous.End
            if shift < text.Length {
                if period == 0 {
                    period = literal.Period()
                    verified[literal] = Verified(previous.End, period)
                }
                // A proven periodic overlap need not be compared again.
                if shift % period == 0 {
                    from = text.Length - int32(shift)
                }
            }
        }
        for i in from ... text.Length {
            if chars[Slot(start + i + 1)] != text[i] {
                Compared += i - from + 1
                return false
            }
        }
        Compared += text.Length - from
        verified[literal] = Verified(position, period)
        return true
    }
}

internal class ClientScan {
    private data struct GroupRef(Shard int32, Group int32, Length int32)

    private var window ClientWindow = ClientWindow()
    private let waiting PriorityQueue[GroupRef, int64] = PriorityQueue[GroupRef, int64]()
    private let ready List[GroupRef] = List[GroupRef]()
    private var count int32 = 0
    internal var Probes int64 = 0
    internal prop Capacity int32 -> window.Capacity
    internal prop Compared int64 -> window.Compared

    internal func Clear() {
        window = ClientWindow()
        waiting.Clear()
        ready.Clear()
        count = 0
    }

    internal func Prepare(matcher ClientMatcher, activation List[int64]? = nil, maxLength int32 = int32.MaxValue) {
        if matcher.Count == count {
            return
        }
        count = matcher.Count
        waiting.Clear()
        ready.Clear()
        var longest = 0
        // The schedule stores only positions, not shard references. A stream
        // holds no superseded indexes, nor does an addition replay its tail.
        for i in 0 ... matcher.Shards.Length {
            let groups = matcher.Shards[i].Index.Groups
            for j in 0 ... groups.Count {
                let group = groups[j]
                if group.Length > maxLength {
                    continue
                }
                longest = Math.Max(longest, group.Length)
                let offset = if activation == nil { 0L } else { activation[group.FirstOwner] }
                waiting.Enqueue(GroupRef(i, j, group.Length), offset + group.Length)
            }
            if longest != 0 {
                window.Reserve(longest)
            }
        }
    }

    private func Activate(group GroupRef) {
        var first = 0
        var end = ready.Count
        while first < end {
            let middle = first + (end - first) / 2
            if ready[middle].Length >= group.Length {
                first = middle + 1
            } else {
                end = middle
            }
        }
        ready.Insert(first, group)
    }

    internal func Step(matcher ClientMatcher, c char, end int64, activation List[int64]? = nil) int32 {
        if window.Capacity == 0 {
            return 0
        }
        window.Append(c)
        while waiting.TryPeek(out let group, out let eligibleAt) && eligibleAt <= end {
            let _ = waiting.Dequeue()
            Activate(group)
        }
        for item in ready {
            let group = matcher.Shards[item.Shard].Index.Groups[item.Group]
            Probes++
            if group.Hit(window, end, activation) {
                return group.Length
            }
        }
        return 0
    }
}
