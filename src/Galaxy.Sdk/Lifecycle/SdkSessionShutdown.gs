package Galaxy.Sdk

import System
import System.Collections.Generic
import System.Runtime.ExceptionServices
import System.Threading
import System.Threading.Tasks

internal interface ISdkStopSession {
    func DisconnectAsync(token CancellationToken) Task;
    func MarkDisconnected();
}

internal shared class SdkSessionShutdown {
    internal async func DetachAsync(sessions IReadOnlyList[ISdkStopSession], clock TimeProvider,
                                   isClosed Func[bool], escalation CancellationToken = default(CancellationToken)) Task[IReadOnlyList[Exception]] {
        if sessions.Count == 0 || escalation.IsCancellationRequested || isClosed.Invoke() { return Array.Empty[Exception]() }
        let deadline = escalation.CanBeCanceled ? CancellationTokenSource.CreateLinkedTokenSource(escalation) : CancellationTokenSource()
        let timer = clock.CreateTimer(_ -> {
            try { deadline.Cancel() }
            catch (ObjectDisposedException) { }
            catch (AggregateException) { }
        }, nil, TimeSpan.FromMilliseconds(SdkTimeouts.DetachBudgetMilliseconds), Timeout.InfiniteTimeSpan)
        let ended Func[bool] = () -> escalation.IsCancellationRequested || isClosed.Invoke()
        return await ReleaseDeadlineAsync(DetachSessionsAsync(sessions, clock, ended, deadline.Token), deadline, timer)
            .ConfigureAwait(false)
    }

    private async func ReleaseDeadlineAsync(work Task[IReadOnlyList[Exception]], deadline CancellationTokenSource,
                                            timer ITimer) Task[IReadOnlyList[Exception]] {
        using let ownedDeadline = deadline
        using let ownedTimer = timer
        return await work.ConfigureAwait(false)
    }

    private async func DetachSessionsAsync(sessions IReadOnlyList[ISdkStopSession], clock TimeProvider,
                                          isClosed Func[bool], token CancellationToken) Task[IReadOnlyList[Exception]] {
        let errors = List[Exception]()
        for var i = 0; i < sessions.Count; i++ {
            let result = await DetachOneAsync(sessions[i], clock, isClosed, token).ConfigureAwait(false)
            if result != nil { errors.Add(result) }
        }
        if isClosed.Invoke() { return Array.Empty[Exception]() }
        return errors
    }

    private async func DetachOneAsync(session ISdkStopSession, clock TimeProvider, isClosed Func[bool],
                                     token CancellationToken) Task[Exception?] {
        for var attempt = 0; attempt < 3; attempt++ {
            if isClosed.Invoke() { return nil }
            if token.IsCancellationRequested { break }
            let failure = await SdkClientConnection.CaptureFailureAsync(
                DisconnectAsync(session, clock, token)).ConfigureAwait(false)
            if failure == nil || isClosed.Invoke() { return nil }
            if token.IsCancellationRequested { break }
            if attempt == 2 { return failure.SourceException }
            let delay = attempt == 0 ? SdkTimeouts.FirstDetachRetryMilliseconds : SdkTimeouts.SecondDetachRetryMilliseconds
            if !await BackoffAsync(delay, clock, token).ConfigureAwait(false) { break }
        }
        return isClosed.Invoke() ? nil : TimeoutException("The session did not detach before the stop deadline.")
    }

    private async func DisconnectAsync(session ISdkStopSession, clock TimeProvider, token CancellationToken) Task {
        token.ThrowIfCancellationRequested()
        await WaitForDisconnectAsync(session.DisconnectAsync(token), clock, token).ConfigureAwait(false)
    }

    private func WaitForDisconnectAsync(disconnect Task, clock TimeProvider, token CancellationToken) Task {
        SdkClientConnection.Observe(disconnect)
        return disconnect.WaitAsync(Timeout.InfiniteTimeSpan, clock, token)
    }

    private func BackoffAsync(milliseconds int32, clock TimeProvider, token CancellationToken) Task[bool] {
        let ready = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
        let timer = clock.CreateTimer(_ -> { let _ = ready.TrySetResult(true) }, nil,
            TimeSpan.FromMilliseconds(milliseconds), Timeout.InfiniteTimeSpan)
        return ReleaseBackoffAsync(SdkClientConnection.CaptureFailureAsync(
            ready.Task.WaitAsync(Timeout.InfiniteTimeSpan, clock, token)), timer)
    }

    private async func ReleaseBackoffAsync(work Task[ExceptionDispatchInfo?], timer ITimer) Task[bool] {
        using let owned = timer
        return await work.ConfigureAwait(false) == nil
    }
}
