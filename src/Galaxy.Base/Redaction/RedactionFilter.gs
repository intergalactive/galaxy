package Galaxy.Base.Redaction

import Galaxy.Base.Protocol
import System
import System.Collections.Generic
import System.IO
import System.Text
import System.Text.Encodings.Web
import System.Text.Json

public class RedactionFilter {
    public const Marker string = "******"
    private const ClientLimit int32 = 1024

    private data struct RotationKey(Owner object?, Name string, Account string?)

    private class Entry {
        private let value string
        internal let Rotation RotationKey?
        internal let Leases HashSet[Lease] = HashSet[Lease]()

        internal init(value string, rotation RotationKey?) {
            this.value = value
            Rotation = rotation
        }

        internal func Matches(candidate string) bool -> value == candidate

        private func Forms() List[string] {
            let forms = List[string](4){value}
            for encoded in []string{Convert.ToBase64String(Encoding.UTF8.GetBytes(value)),
                    JsonEncodedText.Encode(value).ToString(),
                    JsonEncodedText.Encode(value, JavaScriptEncoder.UnsafeRelaxedJsonEscaping).ToString()} {
                if !forms.Contains(encoded) {
                    forms.Add(encoded)
                }
            }
            return forms
        }

        internal func Compile(index PrefixIndex) {
            for form in Forms() {
                index.AddLiteral(form)
            }
        }

        internal func AddClientForms(forms List[ClientForm], owner int32) {
            forms.Add(ClientForm(value, 2 * owner))
            forms.Add(ClientForm(Convert.ToBase64String(Encoding.UTF8.GetBytes(value)), 2 * owner + 1))
        }

        internal func AddNormalizedForm(index PrefixIndex) {
            let normalized = NormalizeShellLineEndings(value)
            if normalized != value { index.AddLiteral(normalized) }
        }
    }

    // A stale lease can only remove its own entry, never a later registration
    // of the same value. Eviction also releases the value while the lease lives.
    private class Lease : IDisposable {
        private let owner RedactionFilter
        internal let Expires DateTimeOffset?

        internal init(owner RedactionFilter, expiry DateTimeOffset?) {
            this.owner = owner
            Expires = expiry
        }

        public func Dispose() {
            lock owner.gate {
                owner.Remove(this)
            }
        }
    }

    private let gate object = Object()
    private let compileGate object = Object()
    private let clock TimeProvider
    private let entries Dictionary[Lease, Entry] = Dictionary[Lease, Entry]()
    private let rotations Dictionary[RotationKey, List[Entry]] = Dictionary[RotationKey, List[Entry]]()
    private let clients List[Entry] = List[Entry]()
    private var nextExpiry DateTimeOffset? = nil
    private var clientIndex ClientMatcher = ClientMatcher([]ClientShard{}, 0, 0)
    private var rotatingIndex PrefixIndex? = nil
    private var shellIndex PrefixIndex? = nil
    private var rotationVersion int64 = 0

    public init(clock TimeProvider) {
        ArgumentNullException.ThrowIfNull(clock)
        this.clock = clock
    }

    public func Register(value string, expiry DateTimeOffset? = nil) IDisposable {
        return Add(nil, value, expiry)
    }

    // Each secret-store item rotates like a provider key: its 16 newest values stay registered.
    // Re-registering a retained value only refreshes its rotation position, without another lease.
    internal func RegisterStoredValue(owner object, service string, account string, value string) {
        if value.Length == 0 { return }
        let key = RotationKey(owner, service, account)
        lock gate {
            if rotations.TryGetValue(key, out let rotation) {
                for existing in rotation {
                    if existing.Matches(value) {
                        let _ = rotation.Remove(existing)
                        rotation.Add(existing)
                        return
                    }
                }
            }
            let _ = Add(key, value, nil)
        }
    }

    internal func RemoveStoredValues(owner object, service string, account string) {
        lock gate {
            if !rotations.Remove(RotationKey(owner, service, account), out let rotation) { return }
            for entry in rotation {
                for lease in entry.Leases { let _ = entries.Remove(lease) }
            }
            InvalidateRotation()
        }
    }

    public func RegisterProviderKey(provider string, value string, expiry DateTimeOffset? = nil) IDisposable {
        ArgumentException.ThrowIfNullOrEmpty(provider)
        return Add(RotationKey(nil, provider, nil), value, expiry)
    }

    public func AddClientValues(values IEnumerable[string]) bool {
        ArgumentNullException.ThrowIfNull(values)
        let pending = List[Entry]()
        for value in values {
            if value == nil || value.Length > 8192 || Encoding.UTF8.GetByteCount(value) > 8192 {
                return false
            }
            if value.Length != 0 {
                if pending.Count == ClientLimit {
                    return false
                }
                pending.Add(Entry(value, nil))
            }
        }
        lock gate {
            if clients.Count + pending.Count > ClientLimit {
                return false
            }
            if pending.Count != 0 {
                clients.AddRange(pending)
                shellIndex = nil
            }
            return true
        }
    }

    public func Redact(text string) string -> RedactText(text, true)

    internal func RedactRegistered(text string) string -> RedactText(text, false)

    private func RedactText(text string, scanTokens bool) string {
        ArgumentNullException.ThrowIfNull(text)
        return Snapshot().RedactText(text, scanTokens)
    }

    public func RedactJson(json string, trustedBase64Paths IEnumerable[string]? = nil) string {
        using let document = JsonDocument.Parse(json)
        return JsonRedactor(Snapshot(), trustedBase64Paths).Redact(document.RootElement)
    }

    public func RedactLogText(text string) string ->
        JsonRedactor(Snapshot(), nil, true).RedactLogText(text)

    public func RedactLogFields(value JsonElement) JsonElement ->
        JsonElement.Parse(JsonRedactor(Snapshot(), nil, true).Redact(value),
            JsonDocumentOptions{MaxDepth: Limits.MaxJsonNestingDepth})

    internal func TryRedactLogFields(value JsonElement, maxBytes int32, maxScalarBytes int32, out fields JsonElement) bool ->
        JsonRedactor(Snapshot(), nil, true).TryRedactLogFields(value, maxBytes, maxScalarBytes, out fields)

    public func RedactJsonValues(value JsonElement) JsonElement ->
        RedactJsonValues(value, Snapshot(), nil)

    internal func RedactJsonValues(value JsonElement, snapshot MatcherSnapshot, trustedRootValue string?) JsonElement ->
        JsonElement.Parse(JsonRedactor(snapshot, nil, logFields: true, preserveStructure: true)
            .RedactStructure(value, trustedRootValue).Span, JsonDocumentOptions{MaxDepth: Limits.MaxJsonNestingDepth})

    internal func HasRegisteredMatch(text string) bool -> Snapshot().ScanRegistered(text)

    public func CreateStream(writer TextWriter) StreamingRedactor {
        ArgumentNullException.ThrowIfNull(writer)
        return StreamingRedactor(this, writer)
    }

    internal func CreateRegisteredShellStream(writer TextWriter) StreamingRedactor ->
        StreamingRedactor(this, writer, registeredOnly: true, normalizeShellLines: true)

    shared {
        internal func NormalizeShellLineEndings(value string) string -> value.Replace("\r\n", "\n").Replace('\r', '\n')
    }

    private func Add(key RotationKey?, value string, expiry DateTimeOffset?) IDisposable {
        ArgumentException.ThrowIfNullOrEmpty(value)
        let lease = Lease(this, expiry)
        lock gate {
            let now = clock.GetUtcNow()
            Prune(now)
            if let end = expiry {
                if end <= now {
                    return lease
                }
                if nextExpiry == nil || end < nextExpiry!! {
                    nextExpiry = end
                }
            }
            var entry = Entry(value, key)
            if let id = key {
                if !rotations.ContainsKey(id) {
                    rotations.Add(id, List[Entry]())
                }
                let rotation = rotations[id]
                for existing in rotation {
                    if existing.Matches(value) {
                        entry = existing
                        break
                    }
                }
                // A refresh moves the existing slot to the back of the
                // rotation. Each lease still expires independently.
                let _ = rotation.Remove(entry)
                if rotation.Count == 16 {
                    let oldest = rotation[0]
                    for stale in oldest.Leases {
                        let _ = entries.Remove(stale)
                    }
                    rotation.RemoveAt(0)
                }
                rotation.Add(entry)
            }
            AttachLease(entry, lease)
        }
        return lease
    }

    private func AttachLease(entry Entry, lease Lease) {
        if entry.Leases.Count == 0 { InvalidateRotation() }
        let _ = entry.Leases.Add(lease)
        entries.Add(lease, entry)
    }

    private func Remove(lease Lease) {
        if entries.Remove(lease, out let entry) {
            let _ = entry.Leases.Remove(lease)
            if entry.Leases.Count != 0 {
                return
            }
            if let id = entry.Rotation {
                let rotation = rotations[id]
                let _ = rotation.Remove(entry)
                if rotation.Count == 0 {
                    let _ = rotations.Remove(id)
                }
            }
            InvalidateRotation()
        }
    }

    private func Prune(now DateTimeOffset) {
        if nextExpiry == nil || nextExpiry!! > now {
            return
        }
        nextExpiry = nil
        for pair in entries {
            if let end = pair.Key.Expires {
                if end <= now {
                    Remove(pair.Key)
                } else if nextExpiry == nil || end < nextExpiry!! {
                    nextExpiry = end
                }
            }
        }
    }

    private func InvalidateRotation() {
        rotatingIndex = nil
        shellIndex = nil
        rotationVersion++
    }

    private func Cached(normalizeShellLines bool) MatcherSnapshot? {
        lock gate {
            Prune(clock.GetUtcNow())
            let index = if normalizeShellLines { shellIndex } else { rotatingIndex }
            if clientIndex.Count == clients.Count && index != nil {
                return MatcherSnapshot(clientIndex, index, rotationVersion)
            }
            return nil
        }
    }

    private func Build(entries IEnumerable[Entry], clientValues []Entry, normalizeShellLines bool) PrefixIndex {
        let index = PrefixIndex()
        for entry in entries {
            entry.Compile(index)
            if normalizeShellLines { entry.AddNormalizedForm(index) }
        }
        if normalizeShellLines {
            for client in clientValues { client.AddNormalizedForm(index) }
        }
        index.Build()
        return index
    }

    private func BuildClients(previous ClientMatcher, values []Entry) ClientMatcher {
        let shards = List[ClientShard]()
        var longest = previous.Longest
        var start = 0
        var size = ClientShardIndex.BlockSize
        // Full blocks never rebuild. Only the unfinished block is partitioned
        // dyadically, bounding both cursor count and transient compaction memory.
        while start < values.Length {
            if values.Length - start >= size {
                var existing ClientShard? = nil
                for shard in previous.Shards {
                    if shard.Start == start && shard.Count == size {
                        existing = shard
                        break
                    }
                }
                if let shard = existing {
                    shards.Add(shard)
                } else {
                    let forms = List[ClientForm](2 * size)
                    for i in start ... start + size {
                        values[i].AddClientForms(forms, i)
                    }
                    let index = ClientShardIndex(forms, start)
                    longest = Math.Max(longest, index.Longest)
                    shards.Add(ClientShard(start, size, index))
                }
                start += size
            } else {
                size = size >> 1
            }
        }
        return ClientMatcher(shards.ToArray(), values.Length, longest)
    }

    internal func Snapshot(normalizeShellLines bool = false) MatcherSnapshot {
        if let current = Cached(normalizeShellLines) {
            return current
        }
        // Serialize builders, not updates. Both source sets are captured
        // at the same instant; rotating builds are published only if current.
        lock compileGate {
            var client = ClientMatcher([]ClientShard{}, 0, 0)
            var rotating PrefixIndex? = nil
            var clientEntries []Entry = []Entry{}
            var rotatingEntries HashSet[Entry]? = nil
            var clientCount = 0
            var version int64 = 0
            lock gate {
                Prune(clock.GetUtcNow())
                client = clientIndex
                rotating = if normalizeShellLines { shellIndex } else { rotatingIndex }
                clientCount = clients.Count
                version = rotationVersion
                if client.Count != clientCount || (normalizeShellLines && rotating == nil) {
                    clientEntries = clients.ToArray()
                }
                if rotating == nil {
                    rotatingEntries = HashSet[Entry](entries.Values)
                }
            }
            if client.Count != clientCount {
                client = BuildClients(client, clientEntries)
            }
            if rotating == nil {
                rotating = Build(rotatingEntries!!, clientEntries, normalizeShellLines)
            }
            lock gate {
                // This append-only prefix remains valid even when newer
                // entries were added while it was compiling.
                clientIndex = client
                if rotationVersion == version {
                    if !normalizeShellLines { rotatingIndex = rotating }
                    else if clients.Count == clientCount { shellIndex = rotating }
                }
            }
            return MatcherSnapshot(client, rotating, version)
        }
    }
}
