package Galaxy.Bench

import System
import System.Diagnostics
import System.IO
import System.Threading
import System.Threading.Tasks

internal data class Trial(
    StartupMs float64,
    RecoveryMs float64,
    FrameMs float64,
    IdleBytes int64,
    LoadBytes int64,
    Threads int32,
    ShutdownMs float64
)

public shared class BenchmarkRunner {
    private const FramesPerTrial int32 = 32
    private const ShutdownBudgetMs int32 = 5000
    private const TimeoutMs int32 = 15000

    public func Run(target TargetAdapter, options RunOptions, hotPath HotPathSuite?, runtimePath string? = nil) BenchmarkReport {
        options.Validate()
        let info = target.CreateStartInfo()
        let trials = [options.N]Trial
        for i in -options.Warmup ... options.N {
            let trial = Measure(target, info)
            if i >= 0 {
                trials[i] = trial
            }
        }
        let startup = if let path = runtimePath { StartupSuite.Measure(path, options) } else { nil }
        return BenchmarkReport(options, trials, hotPath?.Measure(options), startup)
    }

    private func Measure(target TargetAdapter, info ProcessStartInfo) Trial {
        let start = Stopwatch.GetTimestamp()
        using let cold = Connect(target, info, out let coldFrames)
        using let _ = coldFrames
        let startup = Stopwatch.GetElapsedTime(start).TotalMilliseconds
        let crash = Stopwatch.GetTimestamp()
        KillTreeAndReapRoot(cold)
        using let child = Connect(target, info, out let frames)
        using let _ = frames
        let recovery = Stopwatch.GetElapsedTime(crash).TotalMilliseconds
        try {
            let idle = ProcessProbe.Read(child)
            let batch = Stopwatch.GetTimestamp()
            for i in 0 ... FramesPerTrial {
                Probe(child, target, frames)
            }
            let overhead = Stopwatch.GetElapsedTime(batch).TotalMilliseconds / FramesPerTrial
            let load = ReadUnderLoad(child, target, frames)
            let shutdown = Shutdown(child, target.ShutdownTrigger, frames)
            return Trial(startup, recovery, overhead, idle.RssBytes, load.RssBytes, load.ThreadCount, shutdown)
        } finally {
            if !child.HasExited {
                KillTreeAndReapRoot(child)
            }
        }
    }

    private func Connect(target TargetAdapter, info ProcessStartInfo, out frames BufferedStream?) Process {
        let child = Process.Start(info)!!
        frames = nil
        try {
            let _ = child.StandardError.BaseStream.CopyToAsync(Stream.Null)
            child.StandardInput.NewLine = "\n"
            if target.ContentLength {
                frames = BufferedStream(child.StandardOutput.BaseStream)
            }
            Probe(child, target, frames)
            return child
        } catch (Exception) {
            using let failed = child
            if !failed.HasExited {
                KillTreeAndReapRoot(failed)
            }
            frames?.Dispose()
            rethrow
        }
    }

    private func Probe(child Process, target TargetAdapter, frames BufferedStream?) {
        let timeout = TimeSpan.FromMilliseconds(TimeoutMs)
        if frames != nil {
            ProbeFramedAsync(child.StandardInput.BaseStream, frames, target, timeout).GetAwaiter().GetResult()
            return
        }
        let start = Stopwatch.GetTimestamp()
        child.StandardInput.WriteLineAsync(target.ProbeFrame).WaitAsync(timeout).GetAwaiter().GetResult()
        for {
            let remaining = timeout - Stopwatch.GetElapsedTime(start)
            if remaining <= TimeSpan.Zero {
                throw TimeoutException("No matching reply from '${target.Path}'.")
            }
            let reply = child.StandardOutput.ReadLineAsync().WaitAsync(remaining).GetAwaiter().GetResult()
            if reply == nil {
                throw EndOfStreamException("'${target.Path}' closed stdout before a matching reply.")
            }
            if target.ReplyPredicate(reply) {
                return
            }
        }
    }

    private async func ProbeFramedAsync(input Stream, output Stream, target TargetAdapter, timeout TimeSpan) Task {
        using let ct = CancellationTokenSource(timeout)
        await ContentLengthFrames.WriteAsync(input, target.ProbeFrame, ct.Token)
        for {
            let reply = await ContentLengthFrames.ReadAsync(output, ct.Token)
            if target.ReplyPredicate(reply) {
                return
            }
        }
    }

    private func ReadUnderLoad(child Process, target TargetAdapter, frames BufferedStream?) ProcessSnapshot {
        // Keep requests flowing during the OS read, outside the timed transport batch.
        using let active = ManualResetEventSlim(false)
        using let stop = ManualResetEventSlim(false)
        let traffic = Task.Run(() -> {
            try {
                while !stop.IsSet {
                    Probe(child, target, frames)
                    active.Set()
                }
            } finally {
                active.Set()
            }
        })
        try {
            active.Wait()
            return ProcessProbe.Read(child)
        } finally {
            stop.Set()
            traffic.GetAwaiter().GetResult()
        }
    }

    private func KillTreeAndReapRoot(child Process) {
        child.Kill(true)
        if !child.WaitForExit(TimeoutMs) {
            throw TimeoutException("PID ${child.Id} did not exit after kill.")
        }
    }

    private func Shutdown(child Process, trigger string?, frames BufferedStream?) float64 {
        let output Stream = frames ?? child.StandardOutput.BaseStream
        let _ = output.CopyToAsync(Stream.Null)
        let start = Stopwatch.GetTimestamp()
        if let frame = trigger {
            let timeout = TimeSpan.FromMilliseconds(TimeoutMs)
            if frames != nil {
                using let ct = CancellationTokenSource(timeout)
                ContentLengthFrames.WriteAsync(child.StandardInput.BaseStream, frame, ct.Token).GetAwaiter().GetResult()
            } else {
                child.StandardInput.WriteLineAsync(frame).WaitAsync(timeout).GetAwaiter().GetResult()
            }
        } else {
            child.StandardInput.Close()
        }
        if !child.WaitForExit(TimeoutMs) {
            throw TimeoutException("Shutdown exceeded the ${ShutdownBudgetMs} ms budget and ${TimeoutMs} ms safety timeout.")
        }
        let ms = Stopwatch.GetElapsedTime(start).TotalMilliseconds
        if ms > ShutdownBudgetMs {
            Console.Error.WriteLine("FLAG shutdown.latency: $ms ms exceeds the ${ShutdownBudgetMs} ms budget (report only).")
        }
        if child.ExitCode != 0 {
            throw InvalidOperationException("Target shutdown returned exit code ${child.ExitCode}.")
        }
        return ms
    }
}
