package Galaxy.Bench

import Galaxy.Base.IO
import System
import System.Diagnostics
import System.IO
import System.Text

internal class DiffWorkload {
    shared {
        internal const Id string = "diff"
        internal const AllocatedId string = "diff.allocated_bytes"
        internal const ColdId string = "diff.cold_start"
        internal const WorkerCommand string = "diff-worker"

        internal func MeasureCold(options RunOptions, command string = WorkerCommand) []float64 {
            let executable = Environment.ProcessPath ?? throw InvalidOperationException("No benchmark host executable.")
            let info = ProcessStartInfo(executable)
            info.UseShellExecute = false
            if Path.GetFileNameWithoutExtension(executable).Equals("dotnet", StringComparison.OrdinalIgnoreCase) {
                info.ArgumentList.Add(Environment.GetCommandLineArgs()[0])
            }
            info.ArgumentList.Add(command)
            let samples = [options.N]float64
            for i in 0 ... (options.Warmup + options.N) {
                let start = Stopwatch.GetTimestamp()
                using let child = Process.Start(info) ?? throw InvalidOperationException("Could not start $command.")
                if !child.WaitForExit(15000) {
                    child.Kill(true)
                    throw TimeoutException("$command timed out.")
                }
                let elapsed = Stopwatch.GetElapsedTime(start).TotalMilliseconds
                if child.ExitCode != 0 {
                    throw InvalidOperationException("$command failed with exit code ${child.ExitCode}.")
                }
                if i >= options.Warmup {
                    samples[i - options.Warmup] = elapsed
                }
            }
            return samples
        }
    }

    private let before string
    private let after string

    internal init() {
        let original = StringBuilder()
        let updated = StringBuilder()
        for i in 0 ... 1024 {
            let _ = original.Append("line $i: original project metadata\n")
            let _ = updated.Append(i % 32 == 0 ? "line $i: updated project metadata\n" : "line $i: original project metadata\n")
        }
        before = original.ToString()
        after = updated.ToString()
    }

    internal func Run() {
        let result = UnifiedDiff.Create("fixture.txt", before, after)
        if result.Patch == nil || result.AddedLines != 32 || result.RemovedLines != 32 {
            throw InvalidOperationException("Unexpected diff benchmark output.")
        }
    }
}
