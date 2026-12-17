package Spike.S2.Json

import Microsoft.Win32.SafeHandles
import System
import System.IO
import System.Runtime.InteropServices
import System.Threading

internal shared class WindowsStdioNative {
    internal const StdOutputHandle int32 = -11

    @DllImport("kernel32.dll", EntryPoint: "GetStdHandle", SetLastError: true)
    internal func GetStdHandle(nStdHandle int32) nint;
}

func OpenRawStdoutStream() Stream {
    if OperatingSystem.IsWindows() {
        let handle = WindowsStdioNative.GetStdHandle(WindowsStdioNative.StdOutputHandle)
        if handle != IntPtr.Zero && handle != IntPtr(-1) {
            try {
                // Console.OpenStandardOutput() swallows ERROR_BROKEN_PIPE/ERROR_NO_DATA on Windows;
                // an unbuffered FileStream over STD_OUTPUT_HANDLE surfaces broken-pipe writes as IOException.
                return FileStream(SafeFileHandle(handle, false), FileAccess.Write, 0)
            } catch (Exception) { }
        }
        return Console.OpenStandardOutput()
    }
    // On Unix, Console.OpenStandardOutput() wraps UnixConsoleStream which silently swallows EPIPE.
    // Opening POSIX STDOUT_FILENO (fd 1) directly via an unbuffered FileStream surfaces EPIPE/ENOSPC/EBADF
    // as IOException immediately so writer faults terminate the RPC server cleanly.
    let stdoutHandle = SafeFileHandle(nint(1), false)
    return FileStream(stdoutHandle, FileAccess.Write, 0)
}

func Main() int32 {
    try {
        using let stdinStream = Console.OpenStandardInput()
        using let stdoutStream = OpenRawStdoutStream()

        let server = JsonRpcServer(stdinStream, stdoutStream)
        return server.RunAsync(CancellationToken.None).GetAwaiter().GetResult()
    } catch (ex Exception) {
        Console.Error.WriteLine("${ex.GetType().Name}: ${ex.Message}")
        Console.Error.Flush()
        return 1
    }
}
