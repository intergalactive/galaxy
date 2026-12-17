package Spike.S1.Transport

import Galaxy.Base.Time
import System
import System.Globalization
import System.Threading

func Main() int32 {
    try {
        using let clockScope = RuntimeClock.CreateForProcess()
        using let stdinStream = Console.OpenStandardInput()
        using let stdoutStream = Console.OpenStandardOutput()

        let server = TransportServer(stdinStream, stdoutStream, clockScope.Clock)
        let exitCode = server.RunAsync(CancellationToken.None).GetAwaiter().GetResult()

        let stats = server.Stats
        Console.Error.Write(
            "OUTBOUND_BYTES=${stats.OutboundBytes.ToString(CultureInfo.InvariantCulture)}\n" +
            "OUTBOUND_FRAMES=${stats.OutboundFrames.ToString(CultureInfo.InvariantCulture)}\n" +
            "OUTBOUND_FLUSHES=${stats.OutboundFlushes.ToString(CultureInfo.InvariantCulture)}\n" +
            "DROPPED_OVERLOAD_REPLIES=${stats.DroppedOverloadReplies.ToString(CultureInfo.InvariantCulture)}\n" +
            "MAX_BATCH_SIZE=${stats.MaxBatchSize.ToString(CultureInfo.InvariantCulture)}\n"
        )
        Console.Error.Flush()
        return exitCode
    } catch (ex Exception) {
        Console.Error.WriteLine("${ex.GetType().Name}: ${ex.Message}")
        Console.Error.Flush()
        return 1
    }
}
