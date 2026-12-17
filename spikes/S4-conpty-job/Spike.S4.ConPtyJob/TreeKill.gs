package Spike.S4.ConPtyJob

import System
import System.Diagnostics
import System.Globalization
import System.IO
import System.Threading
import System.Threading.Tasks

public interface ITaskKillRunner {
    func RunAsync(arguments []string, token CancellationToken) Task[int32];
    func Kill();
}

public shared class TreeKill {
    public async func RunAsync(pid int32, clock TimeProvider, runner ITaskKillRunner) Task[bool] {
        if pid <= 0 {
            throw ArgumentOutOfRangeException("pid")
        }
        let args = []string{"/PID", pid.ToString(CultureInfo.InvariantCulture), "/T", "/F"}
        using let deadline = CancellationTokenSource(TimeSpan.FromSeconds(5), clock)
        try {
            let result = await runner.RunAsync(args, deadline.Token).WaitAsync(deadline.Token)
            deadline.Token.ThrowIfCancellationRequested()
            if result != 0 {
                throw InvalidOperationException("taskkill.exe failed with exit code $result.")
            }
            return true
        } catch (OperationCanceledException) {
            if !deadline.IsCancellationRequested {
                rethrow
            }
            runner.Kill()
            return false
        }
    }
}

internal class TaskKillRunner : ITaskKillRunner, IDisposable {
    private let process Process = Process()

    public async func RunAsync(arguments []string, token CancellationToken) Task[int32] {
        process.StartInfo.FileName = Path.Combine(Environment.SystemDirectory, "taskkill.exe")
        process.StartInfo.UseShellExecute = false
        process.StartInfo.CreateNoWindow = true
        for arg in arguments {
            process.StartInfo.ArgumentList.Add(arg)
        }
        if !process.Start() {
            throw InvalidOperationException("Could not start taskkill.exe.")
        }
        await process.WaitForExitAsync(token)
        return process.ExitCode
    }

    public func Kill() {
        try {
            process.Kill()
        } catch (InvalidOperationException) {
            // The process exited concurrently with cancellation.
        }
    }

    public func Dispose() {
        process.Dispose()
    }
}
