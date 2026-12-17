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

    public func Run(target TargetAdapter, options RunOptions, hotPath HotPathSuite?) BenchmarkReport {
        options.Validate()
        let info = target.CreateStartInfo()
        let trials = [options.N]Trial
        for i in -options.Warmup ... options.N {
            let trial = Measure(target, info)
            if i >= 0 {
                trials[i] = trial
            }
        }
        return BenchmarkReport(options, trials, hotPath?.Measure(options))
    }

    private func Measure(target TargetAdapter, info ProcessStartInfo) Trial {
        let start = Stopwatch.GetTimestamp()
        using let cold = Connect(target, info)
        let startup = Stopwatch.GetElapsedTime(start).TotalMilliseconds
        let crash = Stopwatch.GetTimestamp()
        // Do not charge process-tree enumeration to the simulated crash.
        KillAndReap(cold, false)
        using let child = Connect(target, info)
        let recovery = Stopwatch.GetElapsedTime(crash).TotalMilliseconds
        try {
            let idle = ProcessProbe.Read(child)
            let batch = Stopwatch.GetTimestamp()
            for i in 0 ... FramesPerTrial {
                Probe(child, target)
            }
            let overhead = Stopwatch.GetElapsedTime(batch).TotalMilliseconds / FramesPerTrial
            let load = ReadUnderLoad(child, target)
            let shutdown = Shutdown(child, target.ShutdownTrigger)
            return Trial(startup, recovery, overhead, idle.RssBytes, load.RssBytes, load.ThreadCount, shutdown)
        } finally {
            if !child.HasExited {
                KillAndReap(child, true)
            }
        }
    }

    private func Connect(target TargetAdapter, info ProcessStartInfo) Process {
        let child = Process.Start(info)!!
        try {
            let _ = child.StandardError.BaseStream.CopyToAsync(Stream.Null)
            child.StandardInput.NewLine = "\n"
            Probe(child, target)
            return child
        } catch (Exception) {
            using let failed = child
            if !failed.HasExited {
                KillAndReap(failed, true)
            }
            rethrow
        }
    }

    private func Probe(child Process, target TargetAdapter) {
        let timeout = TimeSpan.FromMilliseconds(TimeoutMs)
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

    private func ReadUnderLoad(child Process, target TargetAdapter) ProcessSnapshot {
        // Keep requests flowing during the OS read, outside the timed transport batch.
        using let active = ManualResetEventSlim(false)
        using let stop = ManualResetEventSlim(false)
        let traffic = Task.Run(() -> {
            try {
                while !stop.IsSet {
                    Probe(child, target)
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

    private func KillAndReap(child Process, entireTree bool) {
        child.Kill(entireTree)
        if !child.WaitForExit(TimeoutMs) {
            throw TimeoutException("PID ${child.Id} did not exit after kill.")
        }
    }

    private func Shutdown(child Process, trigger string?) float64 {
        let _ = child.StandardOutput.BaseStream.CopyToAsync(Stream.Null)
        let start = Stopwatch.GetTimestamp()
        if let frame = trigger {
            child.StandardInput.WriteLineAsync(frame).WaitAsync(TimeSpan.FromMilliseconds(TimeoutMs)).GetAwaiter().GetResult()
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
