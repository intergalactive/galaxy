package Spike.S10.KestrelWs

import System
import System.IO
import System.Threading
import System.Threading.Tasks

class IdleStream : Stream {
    private let inner Stream
    private let abort Action
    private let lifetime CancellationTokenSource
    private let pingToken CancellationToken
    private let clock TimeProvider
    private let timer ITimer
    private let interval TimeSpan = TimeSpan.FromSeconds(30)
    private let gate object = Object()
    private let writer SemaphoreSlim = SemaphoreSlim(1, 1)
    private var lastRead int64
    private var idleEpisode int64 = 0
    private var probed bool = false
    private var stopped bool = false

    public init(inner Stream, clock TimeProvider, requestAborted CancellationToken, abort Action) {
        this.inner = inner
        this.clock = clock
        this.abort = abort
        lifetime = CancellationTokenSource.CreateLinkedTokenSource(requestAborted)
        pingToken = lifetime.Token
        lastRead = clock.GetTimestamp()
        timer = clock.CreateTimer((_) -> Tick(), nil, interval, Timeout.InfiniteTimeSpan)
    }

    private func Tick() {
        var sendPing = false
        var pingEpisode int64 = 0
        var expired = false
        lock gate {
            if stopped {
                return
            }
            let elapsed = clock.GetElapsedTime(lastRead)
            if elapsed >= interval + interval {
                stopped = true
                expired = true
            } else if elapsed < interval {
                let _ = timer.Change(interval - elapsed, Timeout.InfiniteTimeSpan)
            } else {
                let _ = timer.Change(interval + interval - elapsed, Timeout.InfiniteTimeSpan)
                sendPing = !probed
                probed = true
                pingEpisode = idleEpisode
            }
        }
        if expired {
            CancelTimerAndPing()
            abort()
        } else if sendPing {
            let _ = PingAsync(pingEpisode)
        }
    }

    private async func PingAsync(episode int64) Task {
        try {
            await writer.WaitAsync(pingToken)
            try {
                // A Close or new inbound frame may have overtaken this queued ping.
                lock gate {
                    if stopped || !probed || episode != idleEpisode {
                        return
                    }
                }
                await inner.WriteAsync([]uint8{0x89, 0}, 0, 2, pingToken)
            } finally {
                let _ = writer.Release()
            }
        } catch (Exception) {
            if !pingToken.IsCancellationRequested {
                abort()
            }
        }
    }

    public func StopPings() {
        lock gate {
            if stopped {
                return
            }
            stopped = true
        }
        CancelTimerAndPing()
    }

    private func CancelTimerAndPing() {
        timer.Dispose()
        lifetime.Cancel()
        lifetime.Dispose()
    }

    public override async func ReadAsync(buffer []uint8, offset int32, count int32, token CancellationToken) Task[int32] {
        let read = await inner.ReadAsync(buffer, offset, count, token)
        if read > 0 {
            lock gate {
                if !stopped {
                    lastRead = clock.GetTimestamp()
                    idleEpisode += 1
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
            StopPings()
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
