package Spike.S2.Json

import System
import System.Threading

func Main() int32 {
    try {
        using let stdinStream = Console.OpenStandardInput()
        using let stdoutStream = Console.OpenStandardOutput()

        let server = JsonRpcServer(stdinStream, stdoutStream)
        return server.RunAsync(CancellationToken.None).GetAwaiter().GetResult()
    } catch (ex Exception) {
        Console.Error.WriteLine("${ex.GetType().Name}: ${ex.Message}")
        Console.Error.Flush()
        return 1
    }
}
