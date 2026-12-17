package Spike.S10.KestrelWs

import Microsoft.AspNetCore.Http
import Microsoft.AspNetCore.Http.Features
import System
import System.IO
import System.Threading
import System.Threading.Tasks

// Observe the upgraded HTTP/1.1 stream: WebSocket.ReceiveAsync hides control frames,
// including the pong that must reset our injected clock's idle deadline.
class IdleUpgrade(feature IHttpUpgradeFeature, context HttpContext, clock TimeProvider) : IHttpUpgradeFeature {
    public prop IsUpgradableRequest bool -> feature.IsUpgradableRequest

    public async func UpgradeAsync() Task[Stream] {
        let stream = await feature.UpgradeAsync()
        return IdleStream(stream, context, clock)
    }
}

class IdleStream : Stream {
    private let inner Stream
    private let context HttpContext
    private let clock TimeProvider
    private let timer ITimer
    private let interval TimeSpan = TimeSpan.FromSeconds(30)
    private let gate object = Object()
    private let writer SemaphoreSlim = SemaphoreSlim(1, 1)
    private var lastRead int64
    private var probed bool = false
    private var stopped bool = false

    public init(inner Stream, context HttpContext, clock TimeProvider) {
        this.inner = inner
        this.context = context
        this.clock = clock
        lastRead = clock.GetTimestamp()
        timer = clock.CreateTimer((_) -> Tick(), nil, interval, Timeout.InfiniteTimeSpan)
    }

    private func Tick() {
        lock gate {
            if stopped {
                return
            }
            let elapsed = clock.GetElapsedTime(lastRead)
            if elapsed >= interval + interval {
                stopped = true
                context.Abort()
                return
            }
            if elapsed < interval {
                let _ = timer.Change(interval - elapsed, Timeout.InfiniteTimeSpan)
                return
            }
            let _ = timer.Change(interval + interval - elapsed, Timeout.InfiniteTimeSpan)
            if !probed {
                probed = true
                let _ = PingAsync()
            }
        }
    }

    private async func PingAsync() Task {
        try {
            // FIN + ping, unmasked, empty payload. Serialize with ManagedWebSocket's writes.
            await WriteAsync([]uint8{0x89, 0}, 0, 2, context.RequestAborted)
        } catch (Exception) {
            lock gate {
                if !stopped {
                    context.Abort()
                }
            }
        }
    }

    public override async func ReadAsync(buffer []uint8, offset int32, count int32, token CancellationToken) Task[int32] {
        let read = await inner.ReadAsync(buffer, offset, count, token)
        if read > 0 {
            lock gate {
                if !stopped {
                    lastRead = clock.GetTimestamp()
                    probed = false
                    let _ = timer.Change(interval, Timeout.InfiniteTimeSpan)
                }
            }
        }
        return read
    }

    public override async func WriteAsync(buffer []uint8, offset int32, count int32, token CancellationToken) Task {
        await writer.WaitAsync(token)
        try {
            await inner.WriteAsync(buffer, offset, count, token)
        } finally {
            let _ = writer.Release()
        }
    }

    protected override func Dispose(disposing bool) {
        if disposing {
            lock gate {
                stopped = true
                timer.Dispose()
            }
            inner.Dispose()
        }
        base.Dispose(disposing)
    }

    public override prop CanRead bool -> true
    public override prop CanWrite bool -> true
    public override prop CanSeek bool -> false
    public override prop Length int64 { get { throw NotSupportedException() } }
    public override prop Position int64 {
        get { throw NotSupportedException() }
        set { throw NotSupportedException() }
    }
    public override func Flush() { inner.Flush() }
    public override func FlushAsync(token CancellationToken) Task -> inner.FlushAsync(token)
    public override func Read(buffer []uint8, offset int32, count int32) int32 { throw NotSupportedException() }
    public override func Write(buffer []uint8, offset int32, count int32) { throw NotSupportedException() }
    public override func Seek(offset int64, origin SeekOrigin) int64 { throw NotSupportedException() }
    public override func SetLength(value int64) { throw NotSupportedException() }
}
