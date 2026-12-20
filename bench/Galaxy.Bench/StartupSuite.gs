package Galaxy.Bench

import Galaxy.Sdk
import System
import System.Diagnostics
import System.IO
import System.Threading
import System.Threading.Tasks

internal data class StartupTrial(ConnectMs float64, FirstResponseMs float64)

internal shared class StartupSuite {
    internal func Measure(runtimePath string, options RunOptions) []StartupTrial {
        // The synchronous caller may own a context that cannot pump while blocked.
        let measure Func[Task[[]StartupTrial]] = () -> MeasureBatchAsync(runtimePath, options)
        return Task.Run(measure).GetAwaiter().GetResult()
    }

    private async func MeasureBatchAsync(runtimePath string, options RunOptions) Task[[]StartupTrial] {
        let trials = [options.N]StartupTrial
        for i in -options.Warmup ... options.N {
            let trial = await MeasureAsync(runtimePath)
            if i >= 0 {
                trials[i] = trial
            }
        }
        return trials
    }

    private async func MeasureAsync(runtimePath string) Task[StartupTrial] {
        let path = Path.GetFullPath(runtimePath)
        let data = Directory.CreateTempSubdirectory("galaxy-bench-")
        try {
            var spawn int64 = 0
            var connect int64 = 0
            let client = GalaxyClient(GalaxyClientOptions{
                DataDirectory: data.FullName,
                Connection: RuntimeConnection.ForStdio(path: path)
            }, TimeProvider.System, beforeStdioSpawn: () -> { spawn = Stopwatch.GetTimestamp() },
                afterConnectResponse: () -> { connect = Stopwatch.GetTimestamp() })
            using let timeout = CancellationTokenSource(TimeSpan.FromSeconds(15))
            try {
                await client.StartAsync(timeout.Token)
                let reply = await client.PingAsync("startup benchmark", cancellationToken: timeout.Token)
                let first = Stopwatch.GetTimestamp()
                if reply.ProtocolVersion != 1L || reply.Message != "pong: startup benchmark" || spawn == 0 || connect < spawn {
                    throw InvalidOperationException("The startup benchmark did not complete its connect and ping probes.")
                }
                return StartupTrial(Stopwatch.GetElapsedTime(spawn, connect).TotalMilliseconds,
                    Stopwatch.GetElapsedTime(spawn, first).TotalMilliseconds)
            } finally {
                let errors = await client.StopAsync()
                if errors.Count != 0 {
                    throw AggregateException("The startup benchmark did not stop cleanly.", errors)
                }
            }
        } finally {
            data.Delete(true)
        }
    }
}
