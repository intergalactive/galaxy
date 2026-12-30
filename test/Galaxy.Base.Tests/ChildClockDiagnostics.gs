package Galaxy.Base.Tests

import Galaxy.Base.Time
import Galaxy.Testing.Common
import System
import System.Collections.Generic
import System.Diagnostics
import System.Threading
import System.Threading.Tasks
import Xunit.Abstractions

// Names each bounded wall-clock wait in a child-process or virtual-clock test. A timeout reports the phase that
// expired, its elapsed time, the time since the last virtual clock advance, the processor count, earlier phase
// timings and the captured child output. Bounds belong to the caller; this helper never extends them.
internal class ChildClockDiagnostics {
    private const TailLimit int32 = 2048
    private let gate Object = Object()
    private let sinceStart Stopwatch = Stopwatch.StartNew()
    private let output ITestOutputHelper?
    private var timeline string = ""
    private let active List[string] = List[string]()
    private var stdout string = ""
    private var stderr string = ""
    private var clockAdvanceStart TimeSpan? = nil
    private var child RunningChildProcess? = nil

    internal init(options ChildProcessOptions? = nil, output ITestOutputHelper? = nil) {
        this.output = output
        output?.WriteLine("Environment.ProcessorCount=${Environment.ProcessorCount}")
        if let captured = options {
            Capture(captured)
        }
    }

    // Wraps the line callbacks so failure messages include the newest child output.
    internal func Capture(options ChildProcessOptions) {
        let onStdout = options.OnStdoutLine
        options.OnStdoutLine = line -> {
            Volatile.Write(ref stdout, AppendTail(Volatile.Read(in stdout), line))
            onStdout?.Invoke(line)
        }
        let onStderr = options.OnStderrLine
        options.OnStderrLine = line -> {
            Volatile.Write(ref stderr, AppendTail(Volatile.Read(in stderr), line))
            onStderr?.Invoke(line)
        }
    }

    internal func Attach(running RunningChildProcess) RunningChildProcess {
        Volatile.Write(ref child, running)
        return running
    }

    internal async func WaitAsync[T](phase string, task Task[T], bound TimeSpan) Task[T] {
        let entry = Begin(phase)
        let watch = Stopwatch.StartNew()
        try {
            let result = await task.WaitAsync(bound)
            Record(phase, watch.Elapsed)
            return result
        } catch (error TimeoutException) {
            throw TimeoutException(Describe("$phase (limit $bound)", watch.Elapsed), error)
        } finally {
            End(entry)
        }
    }

    internal async func WaitAsync(phase string, task Task, bound TimeSpan) Task {
        let entry = Begin(phase)
        let watch = Stopwatch.StartNew()
        try {
            await task.WaitAsync(bound)
            Record(phase, watch.Elapsed)
        } catch (error TimeoutException) {
            throw TimeoutException(Describe("$phase (limit $bound)", watch.Elapsed), error)
        } finally {
            End(entry)
        }
    }

    // For waits that must block, such as inside a synchronous clock listener.
    internal func Wait(phase string, task Task, bound TimeSpan) {
        let entry = Begin(phase)
        let watch = Stopwatch.StartNew()
        try {
            if !task.Wait(bound) {
                throw TimeoutException(Describe("$phase (limit $bound)", watch.Elapsed))
            }
            Record(phase, watch.Elapsed)
        } finally {
            End(entry)
        }
    }

    // Advances on a dedicated thread so listener and ACK work cannot be starved by the test's own pool thread.
    internal func AdvanceAsync(clock ManualTimeProvider, amount TimeSpan, bound TimeSpan) Task {
        lock gate {
            clockAdvanceStart = sinceStart.Elapsed
        }
        return WaitAsync("virtual clock advance by $amount, including listeners and clock-hook ACKs",
            TestLiveness.RunDedicated(() -> clock.Advance(amount)), bound)
    }

    internal func Describe(phase string, elapsed TimeSpan) string {
        let now = sinceStart.Elapsed
        var advance = "clock not advanced"
        var completed = ""
        var inProgress = ""
        lock gate {
            if let start = clockAdvanceStart {
                advance = "sinceClockAdvance=${now - start}"
            }
            completed = timeline
            for entry in active {
                inProgress += "  $entry\n"
            }
        }
        var process = ""
        if let running = Volatile.Read(in child) {
            process = "; child pid=${running.ProcessId} rootExited=${running.HasRootExited} completed=${running.IsCompleted}"
        }
        return "Phase '$phase' failed; elapsed=$elapsed; sinceStart=$now; $advance; " +
            "Environment.ProcessorCount=${Environment.ProcessorCount}$process\n" +
            "completed phases (newest last):\n$completed" +
            "phases still waiting:\n$inProgress" +
            "child stdout tail:\n${Volatile.Read(in stdout)}\nchild stderr tail:\n${Volatile.Read(in stderr)}"
    }

    private func Begin(phase string) string {
        let entry = "$phase (started at +${sinceStart.Elapsed})"
        lock gate {
            active.Add(entry)
        }
        return entry
    }

    private func End(entry string) {
        lock gate {
            let _ = active.Remove(entry)
        }
    }

    private func Record(phase string, elapsed TimeSpan) {
        let line = "  ${phase}: elapsed=$elapsed, finished at +${sinceStart.Elapsed}"
        lock gate {
            timeline = AppendTail(timeline, line)
        }
        output?.WriteLine(line)
    }

    private func AppendTail(previous string, line string) string {
        let text = previous + line + "\n"
        return text.Substring(Math.Max(0, text.Length - TailLimit))
    }
}
