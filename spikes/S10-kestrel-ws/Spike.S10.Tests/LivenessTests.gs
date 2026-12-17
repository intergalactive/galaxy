package Spike.S10.Tests

import Galaxy.Base.Time
import System
import System.Diagnostics
import System.Security.Authentication
import System.Threading.Tasks
import Xunit

public class LivenessTests {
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
