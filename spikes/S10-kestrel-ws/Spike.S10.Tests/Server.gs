package Spike.S10.Tests

import Galaxy.Base.Time
import Galaxy.Testing.Common
import System
import System.IO
import System.Threading.Tasks
import Xunit

class Server : IDisposable {
    private let process RunningChildProcess
    public prop Url Uri

    private init(process RunningChildProcess, url Uri) {
        this.process = process
        Url = url
    }

    shared {
        public const NetworkFrameworkSwitch string = "DOTNET_SYSTEM_NET_SECURITY_USENETWORKFRAMEWORK"

        public func Start(form string, args []string, clock ManualTimeProvider?, logLevel string) Task[Server] {
            return Start(form, args, clock, logLevel, false)
        }

        public async func Start(form string, args []string, clock ManualTimeProvider?, logLevel string, networkFramework bool) Task[Server] {
            let variant = if clock == nil { form } else { "$form-clock" }
            let name = if OperatingSystem.IsWindows() { "Spike.S10.KestrelWs.exe" } else { "Spike.S10.KestrelWs" }
            let path = Path.Combine(AppContext.BaseDirectory, "servers", variant, name)
            let options = ChildProcessOptions(path)
            options.Arguments.AddRange(args)
            options.TimeProvider = clock
            options.EnableClockHook = clock != nil
            options.EnvironmentVariables["Logging__LogLevel__Default"] = logLevel
            options.EnvironmentVariables["Logging__LogLevel__Microsoft"] = logLevel
            if OperatingSystem.IsMacOS() {
                options.EnvironmentVariables[NetworkFrameworkSwitch] = if networkFramework { "1" } else { "0" }
            }
            let ready = TaskCompletionSource[Uri](TaskCreationOptions.RunContinuationsAsynchronously)
            options.OnStdoutLine = (line string) -> {
                if line.StartsWith("https://127.0.0.1:", StringComparison.Ordinal) {
                    let _ = ready.TrySetResult(Uri(line))
                }
            }
            let process = ChildProcessRunner.Start(options)
            try {
                let exited = process.WaitForExitAsync()
                let _ = await Task.WhenAny(ready.Task, exited).WaitAsync(TimeSpan.FromSeconds(20))
                if exited.IsCompleted {
                    let result = await exited
                    throw InvalidOperationException("Listener exited on startup: ${result.StderrUtf8}")
                }
                let url = await ready.Task
                Assert.True(url.Port > 0)
                if clock != nil {
                    Assert.True(process.ClockServer!!.WaitForClientConnected(TimeSpan.FromSeconds(5)))
                }
                return Server(process, url)
            } catch (Exception) {
                process.Dispose()
                rethrow
            }
        }
    }

    public async func StopAndReadLogs() Task[string] {
        process.KillProcessTree()
        let result = await process.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(10))
        Assert.Contains(Url.Authority, result.StdoutUtf8, StringComparison.Ordinal)
        return result.StdoutUtf8 + result.StderrUtf8
    }

    public func Dispose() {
        process.Dispose()
    }
}
