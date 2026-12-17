package Spike.S1.Transport

import Galaxy.Base.Time
import Microsoft.Win32.SafeHandles
import System
import System.Globalization
import System.IO
import System.Runtime.InteropServices
import System.Threading

func Main() int32 {
    try {
        using let clockScope = RuntimeClock.CreateForProcess()
        using let stdinStream = Console.OpenStandardInput()
        using let stdoutStream = TransportOutput.Open()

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

internal shared class TransportOutput {
    internal func Open() Stream {
        if !Console.IsOutputRedirected {
            return Console.OpenStandardOutput()
        }
        // Console streams silently accept broken-pipe writes. Borrow stdout without buffering
        // so the writer sees the failure and can shut down even when the peer keeps stdin open.
        let handle = if OperatingSystem.IsWindows() { GetStdHandle(-11) } else { nint(1) }
        return FileStream(SafeFileHandle(handle, false), FileAccess.Write, 1, false)
    }

    @DllImport("kernel32.dll", EntryPoint: "GetStdHandle")
    private func GetStdHandle(stdHandle int32) nint;
}
