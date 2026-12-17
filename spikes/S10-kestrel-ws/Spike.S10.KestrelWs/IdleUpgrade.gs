package Spike.S10.KestrelWs

import Microsoft.AspNetCore.Http
import Microsoft.AspNetCore.Http.Features
import System
import System.IO
import System.Threading.Tasks

// Observe the upgraded HTTP/1.1 stream: WebSocket.ReceiveAsync hides control frames,
// including the pong that must reset our injected clock's idle deadline.
class IdleUpgrade(feature IHttpUpgradeFeature, context HttpContext, clock TimeProvider) : IHttpUpgradeFeature {
    private var active IdleStream? = nil
    public prop IsUpgradableRequest bool -> feature.IsUpgradableRequest

    public async func UpgradeAsync() Task[Stream] {
        let stream = await feature.UpgradeAsync()
        let idle = IdleStream(stream, clock, context.RequestAborted, () -> context.Abort())
        active = idle
        return idle
    }

    public func StopPings() {
        active?.StopPings()
    }
}
