package Galaxy.Runtime.Core

import Galaxy.Base.Protocol
import System
import System.IO.Pipelines
import System.Threading
import System.Threading.Tasks

internal enum ManagedConnectionPhase { Open, Closing, Quiesced }

// After quiescence only the signal and its timestamp need to survive in the ID table.
internal class ManagedConnection {
    shared {
        @ThreadStatic
        private var callbackActive bool
        internal prop InCallback bool -> callbackActive
    }

    private let gate object = Object()
    private let clock TimeProvider
    private let asyncSink bool
    private let quiesced TaskCompletionSource = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
    private var quiescedAt int64
    private var input PipeWriter?
    private var deliver Action[ReadOnlyMemory[uint8]]?
    private var writer OutboundFrameWriter?
    private var phase ManagedConnectionPhase = ManagedConnectionPhase.Open
    private var callbackThread int32
    private var draining bool
    private var fenced bool

    internal init(connection ConnectionScope, callback Action[ReadOnlyMemory[uint8]]?, framing FramingKind,
                  inputEnded Action?, completed Action?, sink IOutboundFrameSink?) {
        clock = connection.Engine.Clock
        asyncSink = sink != nil
        if let receive = callback {
            let engine = connection.Engine
            deliver = frame -> {
                using let work = engine.EnterWork()
                receive(frame)
            }
        }
        // The stream codecs consume scanned prefixes, even for frames larger than this window.
        let bounded = connection.Transport is ConnectionTransport.Stdio or ConnectionTransport.Tcp
        let pause = bounded ? 1048576L : int64.MaxValue
        let resume = bounded ? 524288L : pause - 1L
        let pipe = Pipe(PipeOptions(pauseWriterThreshold: pause, resumeWriterThreshold: resume))
        input = pipe.Writer
        let end Action = () -> {
            inputEnded?.Invoke()
            RuntimeInputEnded()
        }
        let running = connection.RunFramedAsync(pipe.Reader, framing, sink ?? InProcessFrameSink(Deliver),
            clock, end, CancellationToken.None, onInputEnd: end, onWriter: BindWriter,
            preserveWriterDrain: PreserveDrain)
        running.ConfigureAwait(false).GetAwaiter().UnsafeOnCompleted(() -> {
            let _ = running.Exception
            RuntimeInputEnded()
            lock gate { if writer == nil { FenceLocked() } }
            completed?.Invoke()
        })
    }

    internal func CompleteInput() {
        lock gate {
            if phase != ManagedConnectionPhase.Open { return }
            draining = true
            EndInputLocked()
        }
    }

    internal async func WriteAsync(bytes ReadOnlyMemory[uint8], cancellationToken CancellationToken) Task[bool] {
        var flush ValueTask[FlushResult]
        lock gate {
            if phase != ManagedConnectionPhase.Open { return false }
            guard let active = input else { return false }
            // The pipe schedules asynchronous reader continuations outside this gate.
            flush = active.WriteAsync(bytes, cancellationToken)
        }
        let result = await flush.ConfigureAwait(false)
        return !result.IsCompleted && !result.IsCanceled
    }

    internal async func CloseAsync(drain bool, budget TimeSpan) Task[bool] {
        let start = clock.GetTimestamp()
        lock gate {
            if phase == ManagedConnectionPhase.Open {
                draining = drain
                if drain { let _ = writer?.Complete() }
                EndInputLocked()
            }
            if !drain && !draining && !fenced {
                FenceLocked()
                writer?.Stop()
            }
            if callbackThread == System.Environment.CurrentManagedThreadId { return false }
        }
        if quiesced.Task.IsCompletedSuccessfully {
            return budget == TimeSpan.Zero || SignalledWithin(start, budget)
        }
        let maxTimer = TimeSpan.FromMilliseconds(uint32.MaxValue - 1U)
        for {
            let remaining = budget - clock.GetElapsedTime(start)
            if remaining <= TimeSpan.Zero { return false }
            // WaitAsync truncates sub-millisecond intervals; use the signal time to enforce the original deadline.
            let interval = remaining > maxTimer ? maxTimer : TimeSpan.FromMilliseconds(Math.Ceiling(remaining.TotalMilliseconds))
            if await WaitForQuiescenceAsync(interval).ConfigureAwait(false) { return SignalledWithin(start, budget) }
            if remaining <= maxTimer { return false }
        }
    }

    internal func OnTcpQuiesced(retire Action) {
        if !asyncSink { return }
        // This signal only completes successfully, after the async writer has stopped.
        let ready = quiesced.Task.ConfigureAwait(false).GetAwaiter()
        if ready.IsCompleted { retire.Invoke() }
        else { ready.UnsafeOnCompleted(retire) }
    }

    private async func WaitForQuiescenceAsync(interval TimeSpan) Task[bool] {
        try {
            await quiesced.Task.WaitAsync(interval, clock).ConfigureAwait(false)
            return true
        } catch (TimeoutException) {
            return quiesced.Task.IsCompletedSuccessfully
        }
    }

    private func SignalledWithin(start int64, budget TimeSpan) bool ->
        clock.GetElapsedTime(start, Volatile.Read(in quiescedAt)) <= budget

    private func RuntimeInputEnded() {
        lock gate {
            EndInputLocked()
            if writer?.IsCompleted == true { FenceLocked() }
        }
    }

    private func EndInputLocked() {
        if phase != ManagedConnectionPhase.Open { return }
        phase = ManagedConnectionPhase.Closing
        input?.Complete()
        input = nil
    }

    private func BindWriter(output OutboundFrameWriter) {
        lock gate { writer = output }
        output.Completion.ConfigureAwait(false).GetAwaiter().UnsafeOnCompleted(() -> {
            lock gate {
                EndInputLocked()
                writer = nil
                FenceLocked()
            }
        })
    }

    private func PreserveDrain() bool {
        lock gate { return draining }
    }

    private func FenceLocked() {
        fenced = true
        deliver = nil
        // A TCP send can still be completing after Stop cancels the writer.
        if callbackThread == 0 && (!asyncSink || writer == nil) && phase != ManagedConnectionPhase.Quiesced {
            phase = ManagedConnectionPhase.Quiesced
            Volatile.Write(ref quiescedAt, clock.GetTimestamp())
            quiesced.SetResult()
        }
    }

    private func Deliver(frame ReadOnlyMemory[uint8]) {
        var callback Action[ReadOnlyMemory[uint8]]
        lock gate {
            if fenced { return }
            callback = deliver!!
            callbackThread = System.Environment.CurrentManagedThreadId
        }
        callbackActive = true
        try { callback.Invoke(frame) }
        finally {
            callbackActive = false
            lock gate {
                callbackThread = 0
                if fenced { FenceLocked() }
            }
        }
    }
}
