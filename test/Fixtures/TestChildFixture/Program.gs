package TestChildFixture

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
    if mode == "inspect-hooks" {
        return RunInspectHooks()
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
    if mode == "hang" {
        return RunHang()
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

internal class RunSpawnGrandchildMarker { }
