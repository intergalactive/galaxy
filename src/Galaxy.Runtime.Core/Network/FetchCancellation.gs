package Galaxy.Runtime.Core

import System
import System.Collections.Concurrent
import System.Threading
import System.Threading.Tasks

internal sealed class FetchCancellation {
    private let requests ConcurrentDictionary[int64, Registration] = ConcurrentDictionary[int64, Registration]()

    internal func Register(id int64?) Registration? {
        if !id.HasValue { return nil }
        if id.Value == 0 { throw ArgumentOutOfRangeException(nameof(id)) }
        let registration = Registration(this, id.Value)
        if requests.TryAdd(id.Value, registration) { return registration }
        registration.DisposeSource()
        throw InvalidOperationException("The HTTP request id is already active.")
    }

    internal func CancelAsync(id int64) Task ->
        if requests.TryGetValue(id, out let request) { request.CancelAsync() } else { Task.CompletedTask }

    internal sealed class Registration : IDisposable {
        private let owner FetchCancellation
        private let id int64
        private let gate object = Object()
        private let source CancellationTokenSource = CancellationTokenSource()
        private var cancelling Task? = nil
        private var released bool = false
        internal let Token CancellationToken

        internal init(owner FetchCancellation, id int64) {
            this.owner = owner
            this.id = id
            Token = source.Token
        }

        internal func CancelAsync() Task {
            lock gate {
                if released { return Task.CompletedTask }
                if let existing = cancelling { return existing }
                let pending = source.CancelAsync()
                cancelling = pending
                return FinishCancelAsync(pending)
            }
        }

        private async func FinishCancelAsync(pending Task) Task {
            try { await pending.ConfigureAwait(false) }
            finally {
                lock gate {
                    cancelling = nil
                    if released { source.Dispose() }
                }
            }
        }

        internal func DisposeSource() -> source.Dispose()

        public func Dispose() {
            lock gate {
                if released { return }
                released = true
                let _ = owner.requests.TryRemove(id, out _)
                if cancelling == nil { source.Dispose() }
            }
        }
    }
}
