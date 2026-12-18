package Spike.S11.SqliteYaml

import Galaxy.Base.Time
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
                return FileStream(SafeFileHandle(handle, false), FileAccess.Write, 0)
            } catch (Exception) { }
        }
        return Console.OpenStandardOutput()
    }
    let stdoutHandle = SafeFileHandle(nint(1), false)
    return FileStream(stdoutHandle, FileAccess.Write, 0)
}

func ParseInitialDbPath(args []string) string? {
    var dbPath string? = nil
    var i = 0
    while i < args.Length {
        let arg = args[i]
        if arg == "--db" {
            if i + 1 >= args.Length {
                throw ArgumentException("Missing database path after '--db'.")
            }
            if dbPath != nil {
                throw ArgumentException("Duplicate '--db' argument.")
            }
            dbPath = args[i + 1]
            i += 2
            continue
        }
        if arg.StartsWith("--db=", StringComparison.Ordinal) {
            let value = arg.Substring(5)
            if string.IsNullOrWhiteSpace(value) {
                throw ArgumentException("Missing database path after '--db='.")
            }
            if dbPath != nil {
                throw ArgumentException("Duplicate '--db' argument.")
            }
            dbPath = value
            i += 1
            continue
        }
        throw ArgumentException("Unknown argument: '$arg'.")
    }
    return dbPath
}

func RunSqliteYaml(args []string) int32 {
    try {
        let initialDbPath = ParseInitialDbPath(args)

        using let clockScope = RuntimeClock.CreateForProcess()
        using let dbHost = SqliteDatabaseHost(clockScope.IsHooked)
        if let dbPath = initialDbPath {
            let _ = dbHost.Open(dbPath)
        }

        using let stdinStream = Console.OpenStandardInput()
        using let stdoutStream = OpenRawStdoutStream()

        using let server = JsonRpcServer(stdinStream, stdoutStream, clockScope.Clock, dbHost, clockScope.IsHooked)
        return server.RunAsync(CancellationToken.None).GetAwaiter().GetResult()
    } catch (ex Exception) {
        Console.Error.WriteLine("${ex.GetType().Name}: ${ex.Message}")
        Console.Error.Flush()
        return 1
    }
}
