package TestChildFixture

import Galaxy.Base.Configuration
import Galaxy.Base.FeatureFlags
import Galaxy.Base.Time
import System
import System.Diagnostics
import System.Globalization
import System.IO
import System.Threading
import System.Threading.Tasks

func Main(args[]string) int32 {
    if args.Length == 0 {
        Console.Error.WriteLine("Missing mode argument.")
        return 1
    }

    let mode = args[0]
    if mode == "raw-bytes" {
        return RunRawBytes()
    }
    if mode == "echo-stdin" {
        return RunEchoStdin()
    }
    if mode == "spam-lines" {
        return RunSpamLines()
    }
    if mode == "sentinel-and-hang" {
        return RunSentinelAndHang()
    }
    if mode == "inspect-hooks" {
        return RunInspectHooks()
    }
    if mode == "inspect-launch" {
        let config = LaunchConfigurationBuilder()
            .WithDataDirectory("/explicit-data")
            .WithProxyMode(ProxyMode.Ambient)
            .Build()
        let flags = FeatureFlagResolver.Resolve()
        Console.WriteLine("${config.DataDirectory}|${config.SecretStore}|${config.ProxyMode}|${flags.IsEnabled("TOOL_SEARCH")}|${flags.IsEnabled("MCP_APPS")}")
        let audit = EnvironmentKnobRegistry.Process.SnapshotReads()
        Console.WriteLine("READS=${audit.Reads.Length}")
        Console.WriteLine("OVERFLOWED=${audit.Overflowed}")
        return 0
    }
    if mode == "sleep-clock" {
        if args.Length < 2 || !int32.TryParse(args[1], NumberStyles.Integer, CultureInfo.InvariantCulture, out let seconds) {
            Console.Error.WriteLine("sleep-clock requires an integer second count.")
            return 1
        }
        return RunSleepClock(seconds)
    }
    if mode == "spawn-grandchild" {
        return RunSpawnGrandchild()
    }
    if mode == "spawn-orphan-pipe" {
        if args.Length < 2 {
            Console.Error.WriteLine("spawn-orphan-pipe requires a ready-file path.")
            return 1
        }
        return RunSpawnOrphanPipe(args[1])
    }
    if mode == "spawn-orphan-stderr" {
        if args.Length < 3 {
            Console.Error.WriteLine("spawn-orphan-stderr requires ready-file and trigger-file paths.")
            return 1
        }
        return RunSpawnOrphanStderr(args[1], args[2])
    }
    if mode == "hang" {
        return RunHang()
    }
    if mode == "hang-quiet" {
        if args.Length < 2 {
            Console.Error.WriteLine("hang-quiet requires a ready-file path.")
            return 1
        }
        return RunHangQuiet(args[1])
    }
    if mode == "hang-stderr" {
        if args.Length < 3 {
            Console.Error.WriteLine("hang-stderr requires ready-file and trigger-file paths.")
            return 1
        }
        return RunHangStderr(args[1], args[2])
    }

    Console.Error.WriteLine("Unknown mode '$mode'.")
    return 1
}

func RunRawBytes() int32 {
    let stdoutBytes = []uint8{0x00, 0x01, 0x02, 0xFF, 0xFE, 0x0D, 0x0A, 0x41}
    let stderrBytes = []uint8{0xDE, 0xAD, 0xBE, 0xEF, 0x0A}
    using let outStream = Console.OpenStandardOutput()
    outStream.Write(stdoutBytes, 0, stdoutBytes.Length)
    outStream.Flush()
    using let errStream = Console.OpenStandardError()
    errStream.Write(stderrBytes, 0, stderrBytes.Length)
    errStream.Flush()
    return 0
}

func RunEchoStdin() int32 {
    using let inStream = Console.OpenStandardInput()
    using let outStream = Console.OpenStandardOutput()
    let buffer = [8192]uint8
    for {
        let read = inStream.Read(buffer, 0, buffer.Length)
        if read <= 0 {
            break
        }
        outStream.Write(buffer, 0, read)
    }
    outStream.Flush()
    return 0
}

func RunSpamLines() int32 {
    let payload = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
    for i in 0 ... 8000 {
        Console.Out.Write("LINE-$i-$payload\n")
    }
    Console.Out.Flush()
    return 0
}

func RunSentinelAndHang() int32 {
    Console.Out.Write("SENTINEL_LINE_1\nSENTINEL_LINE_2\n")
    Console.Out.Flush()
    Console.Error.Write("SENTINEL_ERR\n")
    Console.Error.Flush()
    using let waitForever = ManualResetEventSlim(false)
    waitForever.Wait()
    return 0
}

func RunInspectHooks() int32 {
    let hasClientType = typeof(RuntimeClock).Assembly.GetType("Galaxy.Base.Time.TestClockHookClient") != nil
    Console.Out.Write("HOOKS_COMPILED=${RuntimeClock.IsTestHookCompiledIn}\n")
    Console.Out.Write("CLIENT_TYPE_PRESENT=$hasClientType\n")
    Console.Out.Flush()
    return 0
}

func RunSleepClock(seconds int32) int32 {
    try {
        using let clockScope = RuntimeClock.CreateForProcess()
        let delayTask = Task.Delay(TimeSpan.FromSeconds(float64(seconds)), clockScope.Clock)
        Console.Out.Write("WAITING\n")
        Console.Out.Flush()
        delayTask.GetAwaiter().GetResult()
        Console.Out.Write("DONE ${clockScope.Clock.GetUtcNow().UtcTicks}\n")
        Console.Out.Flush()
        return 0
    } catch (ex Exception) {
        Console.Error.Write("${ex.GetType().Name}: ${ex.Message}\n")
        Console.Error.Flush()
        return 2
    }
}

func RunSpawnGrandchild() int32 {
    let exePath = Environment.ProcessPath ?? "dotnet"
    let assemblyPath = typeof(RunSpawnGrandchildMarker).Assembly.Location
    let psi = ProcessStartInfo()
    psi.UseShellExecute = false
    psi.CreateNoWindow = true
    psi.RedirectStandardOutput = true
    psi.RedirectStandardError = true

    let exeName = Path.GetFileNameWithoutExtension(exePath)
    if string.Equals(exeName, "dotnet", StringComparison.OrdinalIgnoreCase) {
        psi.FileName = exePath
        psi.ArgumentList.Add(assemblyPath)
    } else {
        psi.FileName = exePath
    }
    psi.ArgumentList.Add("hang")

    let child = Process.Start(psi)
    if child == nil {
        Console.Error.WriteLine("Failed to spawn grandchild.")
        return 1
    }

    let readyLine = child.StandardOutput.ReadLine()
    if readyLine == nil || !readyLine.StartsWith("GRANDCHILD_READY ", StringComparison.Ordinal) {
        try {
            child.Kill(true)
        } catch (Exception) { }
        Console.Error.WriteLine("Unexpected grandchild ready line: '${readyLine ?? "<eof>"}'.")
        return 1
    }

    let pidText = readyLine.Substring("GRANDCHILD_READY ".Length).Trim()
    Console.Out.Write("GRANDCHILD_PID=$pidText\n")
    Console.Out.Flush()

    using let waitForever = ManualResetEventSlim(false)
    waitForever.Wait()
    return 0
}

func RunHang() int32 {
    Console.Out.Write("GRANDCHILD_READY ${Environment.ProcessId}\n")
    Console.Out.Flush()
    using let waitForever = ManualResetEventSlim(false)
    waitForever.Wait()
    return 0
}

func RunSpawnOrphanPipe(readyFile string) int32 {
    let exePath = Environment.ProcessPath ?? "dotnet"
    let assemblyPath = typeof(RunSpawnGrandchildMarker).Assembly.Location
    let psi = ProcessStartInfo()
    psi.UseShellExecute = false
    psi.CreateNoWindow = true
    // Inherit stdout/stderr directly so the descendant keeps the runner's pipes open after this process exits.
    psi.RedirectStandardOutput = false
    psi.RedirectStandardError = false

    let exeName = Path.GetFileNameWithoutExtension(exePath)
    if string.Equals(exeName, "dotnet", StringComparison.OrdinalIgnoreCase) {
        psi.FileName = exePath
        psi.ArgumentList.Add(assemblyPath)
    } else {
        psi.FileName = exePath
    }
    psi.ArgumentList.Add("hang-quiet")
    psi.ArgumentList.Add(readyFile)

    let child = Process.Start(psi)
    if child == nil {
        Console.Error.WriteLine("Failed to spawn orphan descendant.")
        return 1
    }

    let deadline = Stopwatch.StartNew()
    while !File.Exists(readyFile) && deadline.Elapsed < TimeSpan.FromSeconds(15) {
        Thread.Sleep(15)
    }
    if !File.Exists(readyFile) {
        try {
            child.Kill(true)
        } catch (Exception) { }
        Console.Error.WriteLine("Orphan descendant did not signal readiness.")
        return 1
    }

    Console.Out.Write("ORPHAN_PID=${child.Id}\n")
    Console.Out.Flush()
    return 0
}

func RunHangQuiet(readyFile string) int32 {
    File.WriteAllText(readyFile, Environment.ProcessId.ToString(CultureInfo.InvariantCulture))
    using let waitForever = ManualResetEventSlim(false)
    waitForever.Wait()
    return 0
}

func RunSpawnOrphanStderr(readyFile string, triggerFile string) int32 {
    let exePath = Environment.ProcessPath ?? "dotnet"
    let assemblyPath = typeof(RunSpawnGrandchildMarker).Assembly.Location
    let psi = ProcessStartInfo()
    psi.UseShellExecute = false
    psi.CreateNoWindow = true
    psi.RedirectStandardOutput = false
    psi.RedirectStandardError = false

    let exeName = Path.GetFileNameWithoutExtension(exePath)
    if string.Equals(exeName, "dotnet", StringComparison.OrdinalIgnoreCase) {
        psi.FileName = exePath
        psi.ArgumentList.Add(assemblyPath)
    } else {
        psi.FileName = exePath
    }
    psi.ArgumentList.Add("hang-stderr")
    psi.ArgumentList.Add(readyFile)
    psi.ArgumentList.Add(triggerFile)

    let child = Process.Start(psi)
    if child == nil {
        Console.Error.WriteLine("Failed to spawn orphan stderr descendant.")
        return 1
    }

    let deadline = Stopwatch.StartNew()
    while !File.Exists(readyFile) && deadline.Elapsed < TimeSpan.FromSeconds(15) {
        Thread.Sleep(15)
    }
    if !File.Exists(readyFile) {
        try {
            child.Kill(true)
        } catch (Exception) { }
        Console.Error.WriteLine("Orphan stderr descendant did not signal readiness.")
        return 1
    }

    Console.Out.Write("ORPHAN_PID=${child.Id}\n")
    Console.Out.Flush()
    return 0
}

func RunHangStderr(readyFile string, triggerFile string) int32 {
    File.WriteAllText(readyFile, Environment.ProcessId.ToString(CultureInfo.InvariantCulture))
    let deadline = Stopwatch.StartNew()
    while !File.Exists(triggerFile) && deadline.Elapsed < TimeSpan.FromSeconds(30) {
        Thread.Sleep(15)
    }
    Console.Error.Write("ORPHAN_STDERR_LINE\n")
    Console.Error.Flush()
    using let waitForever = ManualResetEventSlim(false)
    waitForever.Wait()
    return 0
}

internal class RunSpawnGrandchildMarker { }
