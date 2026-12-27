package Galaxy.Sdk.Tests

import Galaxy.Base.Protocol
import Galaxy.Conformance.Peer
import Galaxy.Sdk
import System
import System.IO
import System.IO.Pipelines
import System.Text.Json
import System.Threading
import System.Threading.Tasks
import Xunit

public class SdkScriptedPeerTests {
    @Theory
    @InlineData(true)
    @InlineData(false)
    public async func ScriptedPeerObservesMatchingCancellationAndSettlesWithItsReply(resultWins bool) Task {
        using let deadline = CancellationTokenSource(TimeSpan.FromSeconds(15))
        using let requestStop = CancellationTokenSource()
        let sdkToPeer = Pipe()
        let peerToSdk = Pipe()
        using let peerInput = sdkToPeer.Reader.AsStream(leaveOpen: true)
        using let peerOutput = peerToSdk.Writer.AsStream(leaveOpen: true)
        let waiter = PostSendWaiter()
        let validator = ApiSchemaValidator.FromBundlePath(Path.Combine(AppContext.BaseDirectory, "scripted-peer-bundle.json"))
        let reply = resultWins ? "\"result\":{\"ok\":true,\"message\":\"hello\"}" :
            "\"error\":{\"code\":-32800,\"message\":\"Request cancelled\"}"
        let script = JsonElement.Parse("[" +
            "{\"expect\":{\"method\":\"ping\",\"params\":{\"message\":\"hello\"},\"as\":\"p\"}}," +
            "{\"wait\":{\"step\":\"sent\"}}," +
            "{\"expectCancel\":{\"to\":\"p\"}}," +
            "{\"reply\":{\"to\":\"p\"," + reply + "}}," +
            "{\"send\":{\"method\":\"host.ping\",\"params\":{\"nonce\":\"cancel me\"},\"as\":\"callback\"}}," +
            "{\"wait\":{\"step\":\"handler entered\"}}," +
            "{\"send\":{\"method\":\"$$/cancelRequest\",\"params\":{\"id\":1}}}," +
            "{\"expectResponse\":{\"to\":\"callback\",\"error\":{\"code\":-32800,\"message\":\"Request cancelled\"}}}," +
            "{\"send\":{\"method\":\"host.ping\",\"params\":{\"nonce\":\"unhandled\"},\"as\":\"unhandled\"}}," +
            "{\"expectResponse\":{\"to\":\"unhandled\",\"error\":{\"code\":-32601,\"message\":\"Unhandled method host.ping\"}}}," +
            "{\"wait\":{\"step\":\"verified\"}}" +
            "]")
        let transport = StreamPeerTransport(peerInput, peerOutput, TextWriter.Null, nil)
        let peer = PeerEngine(validator, transport, waiter, TimeProvider.System, waitForEof: true)
        let sdk = SdkRpcRequests(SdkJsonTransport(peerToSdk.Reader, sdkToPeer.Writer, FramingKind.ContentLength),
            resolveCallback: (_, payload) -> {
                if payload?.GetProperty("nonce").GetString() != "cancel me" { return nil }
                return token -> WaitForHandlerCancellationAsync(waiter, token)
            })
        let peerRun = peer.RunAsync(script, deadline.Token)
        let sdkRun = sdk.RunAsync(deadline.Token)
        var sdkOutputClosed = false
        var peerOutputClosed = false
        try {
            let call = sdk.CallAsync("ping", JsonElement.Parse("{\"message\":\"hello\"}"), requestStop.Token)
            await waiter.Entered.Task.WaitAsync(deadline.Token)
            requestStop.Cancel()
            Assert.False(call.IsCompleted)
            let _ = waiter.Release.TrySetResult(true)
            if resultWins {
                let result = await call.WaitAsync(deadline.Token)
                Assert.True(result.GetProperty("ok").GetBoolean())
                Assert.Equal("hello", result.GetProperty("message").GetString())
            } else {
                let cancelled = await Assert.ThrowsAnyAsync[OperationCanceledException](() -> call.WaitAsync(deadline.Token))
                Assert.Equal(requestStop.Token, cancelled.CancellationToken)
            }
            await waiter.HandlerCancelled.Task.WaitAsync(deadline.Token)
            await waiter.Verified.Task.WaitAsync(deadline.Token)

            sdkToPeer.Writer.Complete()
            sdkOutputClosed = true
            let outcome = await peerRun.WaitAsync(deadline.Token)
            Assert.Equal(0, outcome.ExitCode)
            Assert.False(outcome.ExplicitExit)
            peerToSdk.Writer.Complete()
            peerOutputClosed = true
            await sdkRun.WaitAsync(deadline.Token)
        } finally {
            deadline.Cancel()
            if !sdkOutputClosed { sdkToPeer.Writer.Complete() }
            if !peerOutputClosed { peerToSdk.Writer.Complete() }
            await Task.WhenAll(sdkRun, peerRun).WaitAsync(TimeSpan.FromSeconds(15)).ConfigureAwait(ConfigureAwaitOptions.SuppressThrowing)
            await transport.DisposeAsync()
            sdkToPeer.Reader.Complete()
            peerToSdk.Reader.Complete()
        }
    }

    private async func WaitForHandlerCancellationAsync(waiter PostSendWaiter, token CancellationToken) Task[JsonElement] {
        let _ = waiter.HandlerEntered.TrySetResult(true)
        try {
            await Task.Delay(Timeout.Infinite, token)
            return default(JsonElement)
        } finally {
            if token.IsCancellationRequested { let _ = waiter.HandlerCancelled.TrySetResult(true) }
        }
    }

    private class PostSendWaiter : IStepWaiter {
        internal let Entered TaskCompletionSource[bool] = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
        internal let Release TaskCompletionSource[bool] = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
        internal let HandlerEntered TaskCompletionSource[bool] = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
        internal let HandlerCancelled TaskCompletionSource[bool] = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
        internal let Verified TaskCompletionSource[bool] = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)

        public func WaitForStepAsync(step string, token CancellationToken) Task {
            if step == "handler entered" { return HandlerEntered.Task.WaitAsync(token) }
            if step == "verified" {
                let _ = Verified.TrySetResult(true)
                return Task.CompletedTask
            }
            Assert.Equal("sent", step)
            let _ = Entered.TrySetResult(true)
            return Release.Task.WaitAsync(token)
        }
    }
}
