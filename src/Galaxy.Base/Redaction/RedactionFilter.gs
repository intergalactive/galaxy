package Galaxy.Base.Redaction

import System
import System.Collections.Generic
import System.IO
import System.Text
import System.Text.Encodings.Web
import System.Text.Json

public class RedactionFilter {
    public const Marker string = "******"

    private class Entry {
        private let value string
        internal let Provider string?
        internal let Leases HashSet[Lease] = HashSet[Lease]()

        internal init(value string, provider string?) {
            this.value = value
            Provider = provider
        }

        internal func Matches(candidate string) bool -> value == candidate

        internal func Compile(index PrefixIndex) {
            index.AddLiteral(value)
            index.AddLiteral(Convert.ToBase64String(Encoding.UTF8.GetBytes(value)))
            index.AddLiteral(JsonEncodedText.Encode(value).ToString())
            index.AddLiteral(JsonEncodedText.Encode(value, JavaScriptEncoder.UnsafeRelaxedJsonEscaping).ToString())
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
    private let providers Dictionary[string, List[Entry]] = Dictionary[string, List[Entry]](StringComparer.Ordinal)
    private let clients List[Entry] = List[Entry]()
    private var nextExpiry DateTimeOffset? = nil
    private var clientIndex PrefixIndex? = nil
    private var rotatingIndex PrefixIndex? = nil
    private var rotationVersion int64 = 0

    public init(clock TimeProvider) {
        ArgumentNullException.ThrowIfNull(clock)
        this.clock = clock
    }

    public func Register(value string, expiry DateTimeOffset? = nil) IDisposable {
        return Add(nil, value, expiry)
    }

    public func RegisterProviderKey(provider string, value string, expiry DateTimeOffset? = nil) IDisposable {
        ArgumentException.ThrowIfNullOrEmpty(provider)
        return Add(provider, value, expiry)
    }

    public func AddClientValues(values IEnumerable[string]) bool {
        ArgumentNullException.ThrowIfNull(values)
        let pending = List[Entry]()
        for value in values {
            if value == nil || value.Length > 8192 || Encoding.UTF8.GetByteCount(value) > 8192 {
                return false
            }
            if value.Length != 0 {
                if pending.Count == 1024 {
                    return false
                }
                pending.Add(Entry(value, nil))
            }
        }
        lock gate {
            if clients.Count + pending.Count > 1024 {
                return false
            }
            if pending.Count != 0 {
                clients.AddRange(pending)
                clientIndex = nil
            }
            return true
        }
    }

    public func Redact(text string) string {
        ArgumentNullException.ThrowIfNull(text)
        try {
            return Snapshot().Redact(text, MatchBudget())
        } catch (RedactionLimitException) {
            return RedactionFilter.Marker
        }
    }

    public func RedactJson(json string, trustedBase64Paths IEnumerable[string]? = nil) string {
        using let document = JsonDocument.Parse(json)
        return JsonRedactor(Snapshot(), trustedBase64Paths).Redact(document.RootElement)
    }

    public func CreateStream(writer TextWriter) StreamingRedactor {
        ArgumentNullException.ThrowIfNull(writer)
        return StreamingRedactor(this, writer)
    }

    private func Add(provider string?, value string, expiry DateTimeOffset?) IDisposable {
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
            var entry = Entry(value, provider)
            if let id = provider {
                if !providers.ContainsKey(id) {
                    providers.Add(id, List[Entry]())
                }
                let rotation = providers[id]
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
            if entry.Leases.Count == 0 {
                InvalidateRotation()
            }
            let _ = entry.Leases.Add(lease)
            entries.Add(lease, entry)
        }
        return lease
    }

    private func Remove(lease Lease) {
        if entries.Remove(lease, out let entry) {
            let _ = entry.Leases.Remove(lease)
            if entry.Leases.Count != 0 {
                return
            }
            if let id = entry.Provider {
                let rotation = providers[id]
                let _ = rotation.Remove(entry)
                if rotation.Count == 0 {
                    let _ = providers.Remove(id)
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
        rotationVersion++
    }

    private func Cached() MatcherSnapshot? {
        lock gate {
            Prune(clock.GetUtcNow())
            if clientIndex != nil && rotatingIndex != nil {
                return MatcherSnapshot(clientIndex!!, rotatingIndex!!)
            }
            return nil
        }
    }

    private func Build(entries IEnumerable[Entry]) PrefixIndex {
        let index = PrefixIndex()
        for entry in entries {
            entry.Compile(index)
        }
        index.Build()
        return index
    }

    internal func Snapshot() MatcherSnapshot {
        if let current = Cached() {
            return current
        }
        // Serialize builders, not updates. Both source sets are captured
        // at the same instant, and stale builds are never published.
        lock compileGate {
            var client PrefixIndex? = nil
            var rotating PrefixIndex? = nil
            var clientEntries []Entry = []Entry{}
            var rotatingEntries HashSet[Entry]? = nil
            var clientCount = 0
            var version int64 = 0
            lock gate {
                Prune(clock.GetUtcNow())
                client = clientIndex
                rotating = rotatingIndex
                clientCount = clients.Count
                version = rotationVersion
                if client == nil {
                    clientEntries = clients.ToArray()
                }
                if rotating == nil {
                    rotatingEntries = HashSet[Entry](entries.Values)
                }
            }
            if client == nil {
                client = Build(clientEntries)
            }
            if rotating == nil {
                rotating = Build(rotatingEntries!!)
            }
            lock gate {
                if clients.Count == clientCount {
                    clientIndex = client
                }
                if rotationVersion == version {
                    rotatingIndex = rotating
                }
            }
            return MatcherSnapshot(client, rotating)
        }
    }
}
