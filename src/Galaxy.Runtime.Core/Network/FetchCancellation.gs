package Galaxy.Runtime.Core

import System
import Galaxy.Base.Network
import System.Collections.Generic
import System.Threading
import System.Threading.Tasks

internal sealed class FetchCancellation {
    private let gate object = Object()
    private let requests Dictionary[int64, Registration] = Dictionary[int64, Registration]()
    private let aliases Dictionary[string, Registration] = Dictionary[string, Registration](StringComparer.Ordinal)

    internal func Register(cancellationId string? = nil,
                           ownerToken CancellationToken = default(CancellationToken),
                           run CancellationTokenSource? = nil) Registration {
        lock gate {
            if cancellationId != nil && aliases.ContainsKey(cancellationId) {
                throw InvalidOperationException("The HTTP cancellation id is already active.")
            }
            var key = WireRequestIds.Next()
            while requests.ContainsKey(key) {
                key = WireRequestIds.Next()
            }
            let registration = Registration(this, key, cancellationId, ownerToken, run)
            requests.Add(key, registration)
            if cancellationId != nil { aliases.Add(cancellationId, registration) }
            registration.TrackCancellation()
            return registration
        }
    }

    internal func CancelAsync(id int64) Task {
        var request Registration?
        lock gate { let _ = requests.TryGetValue(id, out request) }
        return request?.CancelAsync() ?? Task.CompletedTask
    }

    internal func CancelAsync(cancellationId string) Task {
        var request Registration?
        lock gate { let _ = aliases.TryGetValue(cancellationId, out request) }
        return request?.CancelAsync() ?? Task.CompletedTask
    }

    private func Remove(registration Registration, cancellationId string?) {
        lock gate {
            if !requests.TryGetValue(registration.Id, out let current) || current != registration { return }
            let _ = requests.Remove(registration.Id)
            if cancellationId != nil { let _ = aliases.Remove(cancellationId) }
        }
    }

    internal sealed class Registration : IDisposable {
        private let owner FetchCancellation
        internal let Id int64
        private let alias string?
        private let gate object = Object()
        private let source CancellationTokenSource
        private let run CancellationTokenSource?
        private var retirement CancellationTokenRegistration
        private var cancelling Task? = nil
        private var released bool = false
        private var dispatched int32
        internal let Token CancellationToken

        internal init(owner FetchCancellation, id int64, alias string?, ownerToken CancellationToken, run CancellationTokenSource?) {
            this.owner = owner
            Id = id
            this.alias = alias
            this.run = run
            source = CancellationTokenSource.CreateLinkedTokenSource(ownerToken, run?.Token ?? CancellationToken.None)
            Token = source.Token
        }

        internal func Dispatch(registry FetchCancellation) {
            if registry != owner || Interlocked.Exchange(ref dispatched, 1) != 0 {
                throw InvalidOperationException("The HTTP request registration cannot be dispatched.")
            }
            lock gate { ObjectDisposedException.ThrowIf(released, this) }
        }

        internal func TrackCancellation() {
            retirement = Token.UnsafeRegister(_ -> owner.Remove(this, alias), nil)
        }

        internal func CancelAsync() Task {
            lock gate {
                if released { return Task.CompletedTask }
                if let existing = cancelling { return existing }
                let pending = if let activeRun = run { Task.WhenAll(source.CancelAsync(), activeRun.CancelAsync()) }
                    else { source.CancelAsync() }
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

        public func Dispose() {
            lock gate {
                if released { return }
                released = true
                let _ = retirement.Unregister()
                owner.Remove(this, alias)
                if cancelling == nil { source.Dispose() }
            }
        }
    }
}
