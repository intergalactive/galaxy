package Galaxy.Runtime.Core

import System
import System.Collections.Generic
import System.IO
import System.Net.Http
import System.Threading
import System.Threading.Tasks

internal sealed class FetchBodyLimitException() : HttpRequestException("HTTP response body limit exceeded.")

internal sealed class FetchStream(url Uri, response HttpResponseMessage, body Stream, lease FetchClientPool.Lease?,
                                  sendCompleted Action? = nil) : IDisposable {
    internal let Url Uri = url
    internal let Status int32 = int32(response.StatusCode)
    internal let StatusText string = response.ReasonPhrase ?? ""
    internal let Headers []FetchHeader = ReadHeaders(response)
    internal prop Location Uri? -> response.Headers.Location
    internal prop HasContentEncoding bool -> response.Content.Headers.NonValidated.Contains("Content-Encoding")
    internal prop RequestId int64 -> registration?.Id ?? 0L
    internal prop BodyStarted bool -> read != 0
    private var clock TimeProvider = TimeProvider.System
    private var deadline CancellationTokenSource? = nil
    private var lifetime CancellationTokenSource? = nil
    private var lifetimeToken CancellationToken
    private var deadlineToken CancellationToken
    private var original CancellationToken
    private var owner CancellationToken
    private var shutdown CancellationToken
    private var untrack Action[FetchStream]? = nil
    private var completeSend Action? = sendCompleted
    private var registration FetchCancellation.Registration? = nil
    private var readMs int32 = 700000
    private var limit int64? = nil
    private var read int64 = 0
    private var busy int32 = 0
    private const Open int32 = 0
    private const Disposed int32 = 1
    private const Cancelled int32 = 2
    private var state int32
    private var closed int32
    private let retired TaskCompletionSource = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)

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
        let _ = lifetimeToken.UnsafeRegister(_ -> Cancel(), nil)
    }

    internal func CompleteSend() {
        Interlocked.Exchange(ref completeSend, nil)?.Invoke()
    }

    private func Cancel() {
        // Shutdown owns retirement and joins its signal after closing the transport.
        if shutdown.IsCancellationRequested {
            CloseTransport()
            return
        }
        if Interlocked.CompareExchange(ref state, Cancelled, Open) != Open { return }
        try { CloseTransport() }
        finally { ReleaseLifetime() }
    }

    internal async func ReadAsync(buffer Memory[uint8], cancellation CancellationToken) ValueTask[int32] {
        let current = Volatile.Read(in state)
        ObjectDisposedException.ThrowIf(current == Disposed, this)
        if current == Cancelled {
            if IsDeadline(cancellation, false) { throw TimeoutException("HTTP response body deadline expired.") }
            throw OperationCanceledException(lifetimeToken)
        }
        if Interlocked.CompareExchange(ref busy, 1, 0) != 0 {
            throw InvalidOperationException("Only one HTTP body read may be pending.")
        }
        using let idle = CancellationTokenSource(TimeSpan.FromMilliseconds(readMs), clock)
        using let linked = CancellationTokenSource.CreateLinkedTokenSource(lifetimeToken, idle.Token, cancellation)
        try {
            linked.Token.ThrowIfCancellationRequested()
            let pending = body.ReadAsync(buffer, linked.Token)
            let count = await pending.ConfigureAwait(false)
            read += count
            linked.Token.ThrowIfCancellationRequested()
            if read > limit { throw FetchBodyLimitException() }
            return count
        } catch (error Exception) {
            Dispose()
            if linked.IsCancellationRequested && IsDeadline(cancellation, idle.IsCancellationRequested) {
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

    private func IsDeadline(cancellation CancellationToken, idleExpired bool) bool ->
        !original.IsCancellationRequested && !owner.IsCancellationRequested &&
        !shutdown.IsCancellationRequested && !cancellation.IsCancellationRequested &&
        registration?.Token.IsCancellationRequested != true && (idleExpired || deadlineToken.IsCancellationRequested)

    public func Dispose() {
        if Interlocked.CompareExchange(ref state, Disposed, Open) != Open { return }
        try { CloseTransport() }
        finally { ReleaseLifetime() }
    }

    internal async func CloseForShutdownAsync(signaling Task) Task {
        if Interlocked.CompareExchange(ref state, Disposed, Open) != Open {
            await retired.Task.ConfigureAwait(false)
            return
        }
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
            try { lease?.Dispose() }
            finally { CompleteSend() }
        }
    }

    private func ReleaseLifetime() {
        try {
            lifetime?.Dispose()
            deadline?.Dispose()
            registration?.Dispose()
        } finally {
            untrack?.Invoke(this)
            retired.SetResult()
        }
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
