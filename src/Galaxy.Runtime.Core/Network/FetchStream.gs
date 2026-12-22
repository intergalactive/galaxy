package Galaxy.Runtime.Core

import System
import System.Collections.Generic
import System.IO
import System.Net.Http
import System.Threading
import System.Threading.Tasks

internal sealed class FetchBodyLimitException() : HttpRequestException("HTTP response body limit exceeded.")

internal sealed class FetchStream(url Uri, response HttpResponseMessage, body Stream, lease FetchClientPool.Lease) : IDisposable {
    internal let Url Uri = url
    internal let Status int32 = int32(response.StatusCode)
    internal let StatusText string = response.ReasonPhrase ?? ""
    internal let Headers []FetchHeader = ReadHeaders(response)
    internal prop Location Uri? -> response.Headers.Location
    internal prop HasContentEncoding bool -> response.Content.Headers.NonValidated.Contains("Content-Encoding")
    internal prop RequestId int64 -> registration?.Id ?? 0L
    private var clock TimeProvider = TimeProvider.System
    private var deadline CancellationTokenSource? = nil
    private var lifetime CancellationTokenSource? = nil
    private var lifetimeToken CancellationToken
    private var deadlineToken CancellationToken
    private var original CancellationToken
    private var owner CancellationToken
    private var shutdown CancellationToken
    private var closeRegistration CancellationTokenRegistration
    private var untrack Action[FetchStream]? = nil
    private var registration FetchCancellation.Registration? = nil
    private var readMs int32 = 700000
    private var limit int64? = nil
    private var read int64 = 0
    private var busy int32 = 0
    private var disposed int32 = 0
    private var closed int32

    internal func SetLifetime(clock TimeProvider, deadline CancellationTokenSource?, lifetime CancellationTokenSource,
                              original CancellationToken, owner CancellationToken, shutdown CancellationToken,
                              registration FetchCancellation.Registration,
                              readMs int32, limit int64?, untrack Action[FetchStream]) {
        this.clock = clock
        this.deadline = deadline
        this.lifetime = lifetime
        lifetimeToken = lifetime.Token
        deadlineToken = deadline?.Token ?? CancellationToken.None
        this.original = original
        this.owner = owner
        this.shutdown = shutdown
        this.untrack = untrack
        this.registration = registration
        this.readMs = readMs
        this.limit = limit
    }

    internal func CloseOnCancellation() {
        closeRegistration = lifetimeToken.UnsafeRegister(_ -> CloseTransport(), nil)
    }

    internal async func ReadAsync(buffer Memory[uint8], cancellation CancellationToken) ValueTask[int32] {
        ObjectDisposedException.ThrowIf(Volatile.Read(in disposed) != 0, this)
        if Interlocked.CompareExchange(ref busy, 1, 0) != 0 {
            throw InvalidOperationException("Only one HTTP body read may be pending.")
        }
        using let idle = CancellationTokenSource(TimeSpan.FromMilliseconds(readMs), clock)
        using let linked = CancellationTokenSource.CreateLinkedTokenSource(lifetimeToken, idle.Token, cancellation)
        try {
            linked.Token.ThrowIfCancellationRequested()
            let pending = body.ReadAsync(buffer, linked.Token)
            let count = await pending.ConfigureAwait(false)
            linked.Token.ThrowIfCancellationRequested()
            read += count
            if read > limit { throw FetchBodyLimitException() }
            return count
        } catch (error Exception) {
            Dispose()
            if linked.IsCancellationRequested && !original.IsCancellationRequested && !owner.IsCancellationRequested &&
                !shutdown.IsCancellationRequested && !cancellation.IsCancellationRequested &&
                registration?.Token.IsCancellationRequested != true &&
                (idle.IsCancellationRequested || deadlineToken.IsCancellationRequested) {
                throw TimeoutException("HTTP response body deadline expired.", error)
            }
            if linked.IsCancellationRequested && !(error is OperationCanceledException) {
                throw OperationCanceledException(linked.Token)
            }
            rethrow
        } finally {
            Volatile.Write(ref busy, 0)
        }
    }

    public func Dispose() {
        if Interlocked.Exchange(ref disposed, 1) != 0 { return }
        try { CloseTransport() }
        finally { ReleaseLifetime() }
    }

    internal async func CloseForShutdownAsync(signaling Task) Task {
        if Interlocked.Exchange(ref disposed, 1) != 0 { return }
        try { CloseTransport() }
        finally {
            // Unlinking the lifetime can wait for an executing cancellation callback.
            await signaling.ConfigureAwait(ConfigureAwaitOptions.SuppressThrowing)
            ReleaseLifetime()
        }
    }

    private func CloseTransport() {
        if Interlocked.Exchange(ref closed, 1) != 0 { return }
        try { response.Dispose() }
        finally {
            lease.Dispose()
        }
    }

    private func ReleaseLifetime() {
        let _ = closeRegistration.Unregister()
        lifetime?.Dispose()
        deadline?.Dispose()
        registration?.Dispose()
        untrack?.Invoke(this)
    }

    shared {
        private func ReadHeaders(response HttpResponseMessage) []FetchHeader {
            let headers = List[FetchHeader]()
            for field in response.Headers.NonValidated {
                for value in field.Value { headers.Add(FetchHeader(field.Key, value)) }
            }
            for field in response.Content.Headers.NonValidated {
                for value in field.Value { headers.Add(FetchHeader(field.Key, value)) }
            }
            return headers.ToArray()
        }
    }
}
