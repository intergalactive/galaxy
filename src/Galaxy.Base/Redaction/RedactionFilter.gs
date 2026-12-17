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
        internal let Expires DateTimeOffset?

        internal init(value string, provider string?, expires DateTimeOffset?) {
            this.value = value
            Provider = provider
            Expires = expires
        }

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

        internal init(owner RedactionFilter) {
            this.owner = owner
        }

        public func Dispose() {
            lock owner.gate {
                owner.Remove(this)
            }
        }
    }

    private let gate object = Object()
    private let clock TimeProvider
    private let entries Dictionary[Lease, Entry] = Dictionary[Lease, Entry]()
    private let providers Dictionary[string, List[Lease]] = Dictionary[string, List[Lease]](StringComparer.Ordinal)
    private let clients List[Entry] = List[Entry]()
    private var nextExpiry DateTimeOffset? = nil
    private var compiled PrefixIndex? = nil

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
                pending.Add(Entry(value, nil, nil))
            }
        }
        lock gate {
            if clients.Count + pending.Count > 1024 {
                return false
            }
            if pending.Count != 0 {
                clients.AddRange(pending)
                compiled = nil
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

    public func RedactJson(json string, base64Fields IEnumerable[string]? = nil) string {
        using let document = JsonDocument.Parse(json)
        return JsonRedactor(Snapshot(), base64Fields).Redact(document.RootElement)
    }

    public func CreateStream(writer TextWriter) StreamingRedactor {
        ArgumentNullException.ThrowIfNull(writer)
        return StreamingRedactor(this, writer)
    }

    private func Add(provider string?, value string, expiry DateTimeOffset?) IDisposable {
        ArgumentException.ThrowIfNullOrEmpty(value)
        let lease = Lease(this)
        let now = clock.GetUtcNow()
        lock gate {
            Prune(now)
            if let end = expiry {
                if end <= now {
                    return lease
                }
                if nextExpiry == nil || end < nextExpiry!! {
                    nextExpiry = end
                }
            }
            if let id = provider {
                if !providers.ContainsKey(id) {
                    providers.Add(id, List[Lease]())
                }
                let rotation = providers[id]
                if rotation.Count == 16 {
                    Remove(rotation[0])
                }
                rotation.Add(lease)
            }
            entries.Add(lease, Entry(value, provider, expiry))
            compiled = nil
        }
        return lease
    }

    private func Remove(lease Lease) {
        if entries.Remove(lease, out let entry) {
            if let id = entry.Provider {
                let rotation = providers[id]
                let _ = rotation.Remove(lease)
                if rotation.Count == 0 {
                    let _ = providers.Remove(id)
                }
            }
            compiled = nil
        }
    }

    private func Prune(now DateTimeOffset) {
        if nextExpiry == nil || nextExpiry!! > now {
            return
        }
        nextExpiry = nil
        for pair in entries {
            if let end = pair.Value.Expires {
                if end <= now {
                    Remove(pair.Key)
                } else if nextExpiry == nil || end < nextExpiry!! {
                    nextExpiry = end
                }
            }
        }
    }

    internal func Snapshot() PrefixIndex {
        let now = clock.GetUtcNow()
        lock gate {
            Prune(now)
            if let current = compiled {
                return current
            }
            let index = PrefixIndex()
            for entry in entries.Values {
                entry.Compile(index)
            }
            for entry in clients {
                entry.Compile(index)
            }
            index.Build()
            compiled = index
            return index
        }
    }
}
