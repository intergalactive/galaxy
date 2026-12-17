package Spike.S10.Tests

import Galaxy.Base.Time
import Spike.S10.KestrelWs
import System
import System.Diagnostics
import System.IO
import System.Security.Authentication
import System.Threading
import System.Threading.Tasks
import Xunit

public class LivenessTests {
    @Theory
    @InlineData("jit")
    @InlineData("aot")
    public async func IdleTickRacingGracefulCloseNeverSendsATrailingPing(form string) Task {
        let clock = ManualTimeProvider()
        using let server = await Server.Start(form, []string{}, clock, "Trace")
        using let peer = WirePeer(server.Url, SslProtocols.Tls12)
        peer.Connect()
        peer.Send(1)
        peer.ExpectFrame(1)
        clock.Advance(TimeSpan.FromSeconds(29))
        peer.Send(8)
        clock.Advance(TimeSpan.FromSeconds(1))
        peer.ExpectCloseAtIdleBoundary()
        clock.Advance(TimeSpan.FromSeconds(30))
        peer.ExpectTransportClose()
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func ShutdownDiscardsPingAlreadyQueuedBehindClose(dispose bool) Task {
        let clock = ManualTimeProvider()
        using let sink = PausedCloseStream()
        using let stream = IdleStream(sink, clock, CancellationToken.None, () -> Assert.Fail("Unexpected abort"))
        let close = stream.WriteAsync([]uint8{0x88, 0}, 0, 2, CancellationToken.None)
        clock.Advance(TimeSpan.FromSeconds(30))
        // Queue a zero-byte write behind the timer to observe completion without sleeps.
        let drained = stream.WriteAsync(Array.Empty[uint8](), 0, 0, CancellationToken.None)
        if dispose {
            cast[IDisposable](stream).Dispose()
        } else {
            stream.StopPings()
        }
        sink.Resume()
        await Task.WhenAll(close, drained).WaitAsync(TimeSpan.FromSeconds(5))
        Assert.Equal(1, sink.FrameWrites)
        Assert.Equal([]uint8{0x88, 0}, sink.ToArray())
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func InFlightPingIsCancelledByCloseOrRequestAbort(requestAbort bool) Task {
        let clock = ManualTimeProvider()
        using let request = CancellationTokenSource()
        using let sink = PausedCloseStream()
        using let stream = IdleStream(sink, clock, request.Token, () -> Assert.Fail("Unexpected abort"))
        clock.Advance(TimeSpan.FromSeconds(30))
        Assert.Equal([]uint8{0x89, 0}, sink.ToArray())
        if requestAbort {
            request.Cancel()
        } else {
            stream.StopPings()
        }
        Assert.True(sink.WriteToken.IsCancellationRequested)
        Assert.Equal(requestAbort, request.IsCancellationRequested)
        sink.Resume()
        await stream.WriteAsync(Array.Empty[uint8](), 0, 0, CancellationToken.None).WaitAsync(TimeSpan.FromSeconds(5))
    }

    @Fact
    public async func InboundReadDiscardsSupersededQueuedPingUnderPausedWriter() Task {
        let clock = ManualTimeProvider()
        using let sink = PausedCloseStream()
        using let stream = IdleStream(sink, clock, CancellationToken.None, () -> Assert.Fail("Unexpected abort"))
        let blocked = stream.WriteAsync([]uint8{0x81, 0}, 0, 2, CancellationToken.None)
        // t=30: first idle tick queues a ping behind the paused writer.
        clock.Advance(TimeSpan.FromSeconds(30))
        // t=40: inbound read resets the idle episode while the first ping is still queued.
        clock.Advance(TimeSpan.FromSeconds(10))
        let read = await stream.ReadAsync([]uint8{0}, 0, 1, CancellationToken.None)
        Assert.Equal(1, read)
        // t=70: next idle tick queues a ping for the new episode while the writer is still paused.
        clock.Advance(TimeSpan.FromSeconds(30))
        // Queue a zero-byte write behind both pings to observe completion without sleeps.
        let drained = stream.WriteAsync(Array.Empty[uint8](), 0, 0, CancellationToken.None)
        sink.Resume()
        await Task.WhenAll(blocked, drained).WaitAsync(TimeSpan.FromSeconds(5))
        Assert.Equal(2, sink.FrameWrites)
        Assert.Equal([]uint8{0x81, 0, 0x89, 0}, sink.ToArray())
    }

    private class PausedCloseStream : MemoryStream {
        private let pending TaskCompletionSource[bool] = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
        public prop FrameWrites int32
        public prop WriteToken CancellationToken

        public override func ReadAsync(buffer []uint8, offset int32, count int32, token CancellationToken) Task[int32] {
            if count <= 0 {
                return Task.FromResult(0)
            }
            buffer[offset] = 0x8A
            return Task.FromResult(1)
        }

        public override func WriteAsync(buffer []uint8, offset int32, count int32, token CancellationToken) Task {
            if count > 0 {
                FrameWrites += 1
                WriteToken = token
                Write(buffer, offset, count)
            }
            return pending.Task
        }

        public func Resume() {
            pending.SetResult(true)
        }
    }

    @Theory
    @InlineData("jit")
    @InlineData("aot")
    public async func IdleDeadlinesFollowInboundFramesAndAbortSilentPeer(form string) Task {
        let clock = ManualTimeProvider()
        using let server = await Server.Start(form, []string{}, clock, "Trace")
        using let peer = WirePeer(server.Url, SslProtocols.Tls12)
        peer.Connect()
        peer.Send(1)
        peer.ExpectFrame(1)
        clock.Advance(TimeSpan.FromSeconds(29))
        peer.ExpectQuiet()
        peer.Send(1)
        peer.ExpectFrame(1)
        clock.Advance(TimeSpan.FromSeconds(29))
        peer.ExpectQuiet()
        clock.Advance(TimeSpan.FromSeconds(1))
        peer.ExpectFrame(9)

        // Reply near the deadline. The peer ping/pong is a processing barrier and
        // exercises control traffic that WebSocket.ReceiveAsync never exposes.
        clock.Advance(TimeSpan.FromSeconds(29))
        peer.Send(10)
        peer.Send(9)
        peer.ExpectFrame(10)
        clock.Advance(TimeSpan.FromSeconds(29))
        peer.ExpectQuiet()
        clock.Advance(TimeSpan.FromSeconds(1))
        peer.ExpectFrame(9)

        // Inbound data also cancels the pending timeout, even without a pong.
        clock.Advance(TimeSpan.FromSeconds(29))
        peer.Send(1)
        peer.ExpectFrame(1)
        clock.Advance(TimeSpan.FromSeconds(29))
        peer.ExpectQuiet()
        clock.Advance(TimeSpan.FromSeconds(1))
        peer.ExpectFrame(9)
        clock.Advance(TimeSpan.FromSeconds(29))
        peer.ExpectQuiet()
        clock.Advance(TimeSpan.FromSeconds(1))
        peer.ExpectTransportClose()
    }

    @Theory
    @InlineData("jit")
    @InlineData("aot")
    public async func RuntimeKeepAliveSuppressesPingDuringTrafficThenAbortsSilentPeer(form string) Task {
        using let server = await Server.Start(form, []string{"--keepalive-probe"}, nil, "Trace")
        using let peer = WirePeer(server.Url, SslProtocols.Tls12)
        peer.Connect()
        // This probe intentionally uses wall time: WebSocketOptions has no clock injection.
        let watch = Stopwatch.StartNew()
        while watch.Elapsed < TimeSpan.FromSeconds(3) {
            peer.Send(1)
            peer.ExpectFrame(1)
            await Task.Delay(100)
        }
        peer.ExpectFrame(9)
        peer.ExpectTransportClose()
        Assert.True(watch.Elapsed < TimeSpan.FromSeconds(10))
    }

    @Theory
    @InlineData("jit")
    @InlineData("aot")
    public async func RuntimeKeepAliveStillRequiresPongWhenTextResumesAfterPing(form string) Task {
        using let server = await Server.Start(form, []string{"--keepalive-probe"}, nil, "Trace")
        using let peer = WirePeer(server.Url, SslProtocols.Tls12)
        peer.Connect()
        peer.ExpectFrame(9)
        peer.Send(1)
        peer.ExpectFrame(1)
        // No second ping: the first outstanding ping still times out.
        peer.ExpectTransportClose()
    }
}
