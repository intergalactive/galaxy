package Galaxy.Runtime.Core

import Galaxy.Base.IO
import System
import System.IO
import System.Text
import System.Text.Unicode
import System.Threading
import System.Threading.Channels
import System.Threading.Tasks

internal class ProcessFileLogSink {
    shared {
        private let Idle TimeSpan = TimeSpan.FromMilliseconds(2)
        private let MaxDelay TimeSpan = TimeSpan.FromMilliseconds(25)
        private let heartbeatInterval TimeSpan = TimeSpan.FromMinutes(15)
        private let marker []uint8 = Encoding.UTF8.GetBytes("\n[oversized log batch truncated]\n")
    }
    private let files ProcessLogFiles
    private let clock TimeProvider
    private let dropped Action
    private let queue Channel[string] = Channel.CreateBounded[string](BoundedChannelOptions(256))
    private let worker Task
    private let prune Task
    private let heartbeat ITimer
    private var queuedChars int64
    private var retentionActive bool

    internal init(files ProcessLogFiles, clock TimeProvider, dropped Action, pidAlive Func[int32, bool],
                  activation Task[bool]? = nil) {
        this.files = files
        this.clock = clock
        this.dropped = dropped
        heartbeat = clock.CreateTimer((_) -> Touch(), nil, heartbeatInterval, heartbeatInterval)
        worker = HostEventWorkers.Start(() -> Task.Run(DrainAsync))
        prune = HostEventWorkers.Start(() -> Task.Run(() -> PruneWhenActiveAsync(pidAlive, activation)))
    }

    internal prop ActivePath string -> files.ActivePath
    internal prop RetentionCompletion Task -> prune

    internal func TryOffer(line string) bool {
        // A longer UTF-16 prefix cannot fit in a segment even as ASCII.
        let candidate = if line.Length > ProcessLogFiles.SegmentBytes {
            line.Substring(0, ProcessLogFiles.SegmentBytes + 1)
        } else { line }
        let length = int64(candidate.Length)
        let total = Interlocked.Add(ref queuedChars, length)
        if total <= 2 * ProcessLogFiles.SegmentBytes && queue.Writer.TryWrite(candidate) { return true }
        let _ = Interlocked.Add(ref queuedChars, -length)
        return false
    }

    internal func StopAsync() Task {
        let _ = queue.Writer.TryComplete()
        heartbeat.Dispose()
        return Task.WhenAll(worker, prune)
    }

    private func Touch() {
        if !Volatile.Read(in retentionActive) { return }
        try { files.Heartbeat() } catch (Exception) {}
    }

    private async func PruneWhenActiveAsync(pidAlive Func[int32, bool], activation Task[bool]?) Task {
        if activation != nil && !await activation.ConfigureAwait(false) { return }
        let initialized = files.Initialization
        // Stopping a sink that never appended must not wait for a directory to appear.
        let completed = await Task.WhenAny(initialized, worker).ConfigureAwait(false)
        if Object.ReferenceEquals(completed, worker) && !initialized.IsCompletedSuccessfully { return }
        Volatile.Write(ref retentionActive, true)
        files.Prune(pidAlive)
    }

    private async func DrainAsync() Task {
        while await queue.Reader.WaitToReadAsync().ConfigureAwait(false) {
            let start = clock.GetTimestamp()
            using let batch = MemoryStream()
            var overflow = false
            var count = 0
            while true {
                if queue.Reader.TryRead(out let line) {
                    let _ = Interlocked.Add(ref queuedChars, -int64(line.Length))
                    if !overflow {
                        overflow = !TryAddLine(batch, line, ref count)
                        if !overflow { count++ }
                    }
                    if overflow { dropped() }
                    if clock.GetElapsedTime(start) >= MaxDelay { break }
                    continue
                }
                let remaining = MaxDelay - clock.GetElapsedTime(start)
                if remaining <= TimeSpan.Zero { break }
                if !await WaitForMoreAsync(if remaining < Idle { remaining } else { Idle }).ConfigureAwait(false) { break }
            }
            try {
                Flush(batch)
            } catch (Exception) {
                for var i = 0; i < count; i++ { dropped() }
            }
        }
    }

    private async func WaitForMoreAsync(delay TimeSpan) Task[bool] {
        using let timeout = CancellationTokenSource(delay, clock)
        try {
            return await queue.Reader.WaitToReadAsync(timeout.Token).ConfigureAwait(false)
        } catch (OperationCanceledException) {
            return false
        }
    }

    private func Flush(batch MemoryStream) ->
        files.Append(batch.GetBuffer().AsSpan(0, int32(batch.Length)))

    private func TryAddLine(batch MemoryStream, line string, ref count int32) bool {
        try {
            return AddLine(batch, line)
        } catch (Exception) {
            batch.SetLength(0)
            batch.Position = 0
            for var i = 0; i < count; i++ { dropped() }
            count = 0
            return false
        }
    }

    private func AddLine(batch MemoryStream, line string) bool {
        let available = ProcessLogFiles.SegmentBytes - marker.Length - int32(batch.Length)
        let size = Encoding.UTF8.GetByteCount(line)
        if size <= available {
            let bytes = Encoding.UTF8.GetBytes(line)
            batch.Write(bytes)
            return true
        }
        if available > 0 {
            let prefix = [available]uint8
            let _ = Utf8.FromUtf16(line.AsSpan(), prefix.AsSpan(), out _, out let used)
            batch.Write(prefix.AsSpan(0, used))
        }
        batch.Write(marker)
        return false
    }
}
