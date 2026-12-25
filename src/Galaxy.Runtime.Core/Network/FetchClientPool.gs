package Galaxy.Runtime.Core

import System
import System.Collections.Generic
import System.Net.Http
import System.Threading

internal data class FetchClientKey(Proxy string?, ConnectTimeout TimeSpan, IdleTimeout TimeSpan, ConnectionLifetime TimeSpan,
                                  NetworkingId string? = nil, Decompress bool = false, ProxyAuthorization string? = nil,
                                  AppleOriginTls bool = false)

internal sealed class FetchClientPool(build Func[FetchClientKey, HttpMessageInvoker]) : IDisposable {
    private let gate object = Object()
    private let cache Dictionary[FetchClientKey, LinkedListNode[Entry]] = Dictionary[FetchClientKey, LinkedListNode[Entry]]()
    private let lru LinkedList[Entry] = LinkedList[Entry]()
    private var closed bool = false

    internal sealed class Entry(key FetchClientKey, client HttpMessageInvoker) {
        internal let Key FetchClientKey = key
        internal let Client HttpMessageInvoker = client
        internal var Users int32 = 0
        internal var Retired bool = false
    }

    internal sealed class Lease : IDisposable {
        private let pool FetchClientPool
        private var owned Entry?
        internal let Client HttpMessageInvoker

        internal init(pool FetchClientPool, entry Entry) {
            this.pool = pool
            owned = entry
            Client = entry.Client
        }

        public func Dispose() {
            if let current = Interlocked.Exchange(ref owned, nil) { pool.Release(current) }
        }
    }

    internal func Rent(key FetchClientKey, exclusive bool) Lease {
        var evicted HttpMessageInvoker? = nil
        var lease Lease
        lock gate {
            ObjectDisposedException.ThrowIf(closed, this)
            if exclusive {
                let entry = Entry(key, build(key))
                entry.Users = 1
                entry.Retired = true
                return Lease(this, entry)
            }
            if cache.TryGetValue(key, out let node) {
                lru.Remove(node)
                lru.AddFirst(node)
                node.Value.Users++
                return Lease(this, node.Value)
            }
            // Handler construction is synchronous and never resolves or dials.
            let entry = Entry(key, build(key))
            entry.Users = 1
            cache.Add(key, lru.AddFirst(entry))
            if cache.Count > 64 {
                let tail = lru.Last!!.Value
                lru.RemoveLast()
                let _ = cache.Remove(tail.Key)
                tail.Retired = true
                if tail.Users == 0 { evicted = tail.Client }
            }
            lease = Lease(this, entry)
        }
        evicted?.Dispose()
        return lease
    }

    private func Release(entry Entry) {
        var dispose = false
        lock gate {
            entry.Users--
            dispose = entry.Retired && entry.Users == 0
        }
        if dispose { entry.Client.Dispose() }
    }

    public func Dispose() {
        let retiring = List[HttpMessageInvoker]()
        lock gate {
            if closed { return }
            closed = true
            for entry in lru {
                entry.Retired = true
                if entry.Users == 0 { retiring.Add(entry.Client) }
            }
            lru.Clear()
            cache.Clear()
        }
        for client in retiring { client.Dispose() }
    }
}
