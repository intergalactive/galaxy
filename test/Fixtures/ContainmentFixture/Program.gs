package ContainmentFixture

import Galaxy.Base
import Galaxy.Base.Configuration
import Galaxy.Base.IO
import Galaxy.Base.Processes
import Galaxy.Base.Time
import System
import System.Collections.Generic
import System.Diagnostics
import System.IO
import System.IO.Pipes
import System.Runtime.InteropServices
import System.Text.Json
import System.Threading
import System.Threading.Tasks

async func Main(args []string) Task[int32] {
    FixtureLifetime.Arm()
    if args.Length == 2 && args[0] == ProcessContainment.SupervisorArgument {
        let modePath = Path.Combine(AppContext.BaseDirectory, "probe-mode")
        let mode = if File.Exists(modePath) { File.ReadAllText(modePath) } else { "" }
        if args[1] == ProcessContainment.SupervisorVersionArgument {
            if mode == "environment" {
                RecordHelperEnvironment("probe-env")
            }
            if mode == "socket-lifetime" &&
                Directory.Exists(File.ReadAllText(Path.Combine(AppContext.BaseDirectory, "probe-socket-directory"))) {
                return 7
            }
            if mode is "orphan" or "hang" or "host-group" {
                let start = ProcessStartInfo(Environment.ProcessPath!!)
                start.ArgumentList.Add(if OperatingSystem.IsWindows() { "child" } else { "detached-child" })
                start.RedirectStandardOutput = true
                try {
                    using let descendant = Process.Start(start) ?? throw InvalidOperationException()
                    using let childDeadline = CancellationTokenSource(FixtureWatchdog.Timeout)
                    let pid = await descendant.StandardOutput.ReadLineAsync(childDeadline.Token)
                    File.WriteAllText(Path.Combine(AppContext.BaseDirectory, "probe-pid"), pid ?? "missing")
                } catch (error System.ComponentModel.Win32Exception) when OperatingSystem.IsMacOS() &&
                    (error.NativeErrorCode == 1 || error.NativeErrorCode == 13) {
                    File.WriteAllText(Path.Combine(AppContext.BaseDirectory, "probe-fork-denied"), "")
                }
                File.WriteAllText(Path.Combine(AppContext.BaseDirectory, "probe-root-pid"), Environment.ProcessId.ToString())
                // Outlive the product's probe deadline plus the test's reaping watchdog, so a root
                // that the product abandons is still live when the test checks it.
                if mode == "hang" { await Task.Delay(TimeSpan.FromSeconds(120)) }
                if mode == "host-group" {
                    let directory = AppContext.BaseDirectory
                    File.WriteAllText(Path.Combine(directory, "probe-ready"), "")
                    using let proceed = CancellationTokenSource(FixtureWatchdog.Timeout)
                    while !File.Exists(Path.Combine(directory, "probe-proceed")) {
                        await Task.Delay(20, proceed.Token)
                    }
                    if FixtureNative.LinuxKill(-int32.Parse(File.ReadAllText(Path.Combine(AppContext.BaseDirectory, "host-group"))), 15) != 0 {
                        return 6
                    }
                    await Task.Delay(TimeSpan.FromSeconds(1))
                }
            }
            let version = if mode == "" { "0.0.0-mismatched-fixture" } else { BuildIdentity.Version }
            Console.WriteLine("${ProcessContainment.SupervisorArgument} $version")
            return 0
        }
        if mode == "environment" { RecordHelperEnvironment("supervisor-env") }
        if OperatingSystem.IsWindows() && File.Exists(Path.Combine(AppContext.BaseDirectory, "probe-handle")) {
            let path = Path.Combine(AppContext.BaseDirectory, "supervisor-sentinel")
            using let handle = File.OpenHandle(path, FileMode.CreateNew, FileAccess.ReadWrite, FileShare.Read)
            if FixtureNative.SetHandleInformation(handle.DangerousGetHandle(), 1U, 1U) == 0 {
                throw IOException("Could not make the supervisor fixture handle inheritable.")
            }
            File.WriteAllLines(Path.Combine(AppContext.BaseDirectory, "supervisor-handle"),
                []string{handle.DangerousGetHandle().ToString(), path})
            return await ProcessContainment.RunSupervisorAsync(args[1])
        }
        if mode == "socket-lifetime" {
            File.WriteAllText(Path.Combine(AppContext.BaseDirectory, "supervisor-socket-directory"), Path.GetDirectoryName(args[1])!!)
        }
        return await ProcessContainment.RunSupervisorAsync(args[1])
    }
    if args.Length == 0 {
        return 2
    }
    if args[0] == "probe-windows-owner" && OperatingSystem.IsWindows() {
        return await ContainmentProbe.RunOwnerAsync(args[4], (input, output, error) -> {
            using let ready = EventWaitHandle.OpenExisting("${args[1]}-ready")
            using let release = EventWaitHandle.OpenExisting("${args[1]}-release")
            let handles = []nint{input, output, error}
            let lines = List[string]{Environment.ProcessId.ToString()}
            for handle in handles {
                if FixtureNative.GetHandleInformation(handle, out let flags) == 0 || (flags & 1U) == 0 {
                    throw IOException("The fixture did not observe an inheritable pipe end.")
                }
                lines.Add(handle.ToString())
            }
            File.WriteAllLines(args[2], lines)
            let _ = ready.Set()
            if !release.WaitOne(FixtureWatchdog.Timeout) { throw TimeoutException("The test did not release the owner.") }
        })
    }
    if args[0] == "probe-socket-owner" {
        File.WriteAllText(Path.Combine(AppContext.BaseDirectory, "probe-socket-directory"), Path.GetDirectoryName(args[2])!!)
        return await ContainmentProbe.RunOwnerAsync(args[2])
    }
    if args[0] == "socket-umask" {
        return await CheckShortSocketsAsync(args[1], args[2])
    }
    if args[0] == "probe-host-setting" && OperatingSystem.IsLinux() {
        let helper = args[2]
        let launch = ContainmentLaunch(helper,
            []string{ProcessContainment.SupervisorArgument, ProcessContainment.SupervisorVersionArgument},
            environment: []KeyValuePair[string, string?]{
                KeyValuePair[string, string?]("DOTNET_ROOT", Path.GetDirectoryName(Environment.ProcessPath!!))
            })
        let ignoreChild = args[1] == "ignore-sigchld"
        let groupSignal = args[1] == "host-group"
        let descriptor = if ignoreChild || groupSignal { -1 } else { int32.Parse(args[1]) }
        if ignoreChild {
            // Initialize the managed child watcher before changing disposition,
            // so the owner exec inherits the host's SIG_IGN.
            using let child = Process.Start("/bin/true") ?? throw InvalidOperationException()
            await child.WaitForExitAsync()
            if FixtureNative.LinuxSignal(17, 1) == -1 { return 3 }
        } else if groupSignal {
            if FixtureNative.LinuxGetProcessGroup() != Environment.ProcessId &&
                FixtureNative.LinuxSetSid() != Environment.ProcessId { return 3 }
            File.WriteAllText(Path.Combine(Path.GetDirectoryName(helper)!!, "host-group"), Environment.ProcessId.ToString())
        } else if UnixSpawnNative.Close(descriptor) != 0 { return 3 }
        using let image = ExecutableImage.Open(helper)
        if image.SpawnPath == "/proc/self/fd/$descriptor" { return 4 }
        let ownerPath = Path.Combine(AppContext.BaseDirectory, "galaxy-runtime")
        using let ownerImage = ExecutableImage.Open(ownerPath)
        let owner = ContainmentLaunch(ownerPath, environment: launch.EnvironmentForSpawn())
        owner.BindImage(ownerImage.Identity)
        let reply = ContainmentProbe.Run(launch, owner, image.Identity)
        return if reply == "${ProcessContainment.SupervisorArgument} ${BuildIdentity.Version}\n" { 0 } else { 5 }
    }
    if args[0] == "normal" {
        Console.WriteLine(await Console.In.ReadLineAsync())
        Console.Error.WriteLine("stderr")
        return 17
    }
    if args[0] == "execution" {
        let environment = Environment.GetEnvironmentVariables()
        let names = List[string]()
        for key in environment.Keys {
            if let name = key as string { names.Add(name) }
        }
        names.Sort(StringComparer.OrdinalIgnoreCase)
        Console.WriteLine("${String.Join(',', names)}\t${environment["GALAXY_EXECUTION_TEST"]}\t" +
            "${environment["SystemRoot"]}\t${environment["PROCESSOR_ARCHITECTURE"]}")
        Console.WriteLine(Environment.CurrentDirectory)
        Console.WriteLine(await Console.In.ReadLineAsync())
        Console.Error.WriteLine(args[1])
        return 17
    }
    if args[0] == "execution-hold" {
        Console.WriteLine(Environment.ProcessId)
        let _ = await Console.In.ReadLineAsync()
        return 0
    }
    if args[0] == "exit" {
        return 42
    }
    if args[0] == "mark-launch" {
        if OperatingSystem.IsWindows() && args.Length == 3 {
            let fields = File.ReadAllLines(args[2])
            if FixtureNative.HandleNamesFile(nint(int64.Parse(fields[0])), fields[1]) { return 7 }
        }
        File.WriteAllText(args[1], "launched")
        return 0
    }
    if args[0] == "persistence-hold" {
        using let lease = await AdvisoryFileLock.AcquireAsync(args[1], ManualTimeProvider(), CancellationToken.None)
        Console.WriteLine("ready")
        let _ = await Console.In.ReadLineAsync()
        return 0
    }
    if args[0] == "persistence-write" {
        let store = JsonFileStore(args[1], ManualTimeProvider(), bool.Parse(args[2]), () -> {
            Console.WriteLine("after-read")
            if Console.ReadLine() != "publish" { throw InvalidOperationException("The publication barrier was not released.") }
        })
        let value = JsonElement.Parse("true")
        let edits = Dictionary[string, JsonElement?](StringComparer.Ordinal)
        for i in 0 ... 1000 { edits.Add("child-$i", value) }
        let _ = await store.WriteKeysAsync(edits, CancellationToken.None)
        return 0
    }
    if args[0] == "persistence-rewrite" {
        let store = JsonFileStore(args[1], TimeProvider.System)
        let _ = await store.WriteKeyAsync("key", JsonElement.Parse("true"), CancellationToken.None)
        return 0
    }
    if args[0] == "persistence-swap-fifo" {
        let path = args[1]
        let duringPublication = bool.Parse(args[2])
        let clock = ManualTimeProvider()
        let token = CancellationToken.None
        let target = AdvisoryFileLock.Resolve(path)
        let swap = () -> {
            File.Delete(target)
            FixtureNative.MakeFifo(target)
        }
        try {
            using let lease = await AdvisoryFileLock.AcquireAsync(path, clock, token)
            if duringPublication {
                let baseline = AtomicFileRead.Capture(lease.TargetPath)
                AtomicFileWriter.WriteCore(path, false, stream -> stream.WriteByte(42), (stream, durable) -> {
                    stream.Flush(durable)
                    swap()
                }, _ -> {}, expectation: AtomicFileExpectation(lease.TargetPath, baseline))
            } else {
                swap()
                let _ = await AtomicFileRead.CaptureAsync(lease.TargetPath, clock, token)
            }
            return 3
        } catch (e IOException) when (e.Message == AtomicFileWriter.DestinationChanged(target).Message) {
            File.Move(target, target + ".fifo")
            let reacquiring = AdvisoryFileLock.AcquireAsync(path, clock, token)
            if !reacquiring.IsCompletedSuccessfully { return 4 }
            using let recovered = await reacquiring
            return 0
        }
    }
    if args[0] == "persistence-reflection-free" {
        if JsonSerializer.IsReflectionEnabledByDefault { return 5 }
        let expected = "quoted \"value\"\n"
        let environment = EnvironmentConfigSection(key -> if key == "example" { expected } else { nil })
        if environment.Get("example")?.GetString() != expected || environment.Get("missing") != nil { return 6 }
        let path = args[1]
        let token = CancellationToken.None
        let store = JsonFileStore(path, ManualTimeProvider(), true)
        let state = await store.ReadAsync(token)
        if !state.CanWrite || state.Problems.Count != 0 { return 7 }
        let tokens = state.Values["authTokens"]
        let account = tokens.GetProperty("account")
        if account.GetProperty("token").GetString() != "sample" || !account.GetProperty("extra").GetBoolean() { return 8 }
        let marketplace = state.Values["defaultMarketplace"]
        if marketplace.GetProperty("registeredAt").GetString() != "sample-date" { return 9 }
        let surrogate = "\"\\ud800\""
        if account.GetProperty("id").GetInt64() != 9007199254740992L ||
            tokens.GetProperty("sibling").GetProperty("label").GetRawText() != surrogate { return 10 }
        let _ = await store.WriteKeyAsync("sandboxOnboardingShown", JsonElement.Parse("true"), token)
        using let published = JsonDocument.Parse(File.ReadAllText(path))
        let persisted = published.RootElement.GetProperty("authTokens")
        if persisted.GetProperty("account").GetProperty("id").GetInt64() != 9007199254740992L ||
            persisted.GetProperty("sibling").GetProperty("label").GetRawText() != surrogate { return 11 }
        return 0
    }
    if args[0] is "shell-tree" or "shell-tree-child" or "shell-tree-grandchild" {
        using let ignore = if OperatingSystem.IsWindows() { nil }
                           else { PosixSignalRegistration.Create(PosixSignal.SIGTERM, ctx -> { ctx.Cancel = true }) }
        // A nonterminal shell must get EOF without the caller closing its input.
        if args[0] == "shell-tree" && await Console.In.ReadLineAsync() != nil { return 5 }
        // The last inherited stdout line confirms all three processes are ready.
        Console.WriteLine(Environment.ProcessId)
        if args[0] != "shell-tree-grandchild" {
            let start = Self()
            start.ArgumentList.Add(if args[0] == "shell-tree" { "shell-tree-child" } else { "shell-tree-grandchild" })
            using let child = Process.Start(start) ?? throw InvalidOperationException()
            await Task.Delay(Timeout.Infinite)
        }
        await Task.Delay(Timeout.Infinite)
    }
    if args[0] == "orphan" || args[0] == "tree" {
        if args[0] == "tree" { Console.WriteLine(Environment.ProcessId) }
        let start = Self()
        start.ArgumentList.Add(if args[1] == "detach" { "detached-child" } else { "child" })
        if args.Length > 2 {
            start.ArgumentList.Add(args[2])
        }
        using let child = Process.Start(start) ?? throw InvalidOperationException()
        let _ = await Console.In.ReadLineAsync()
        return 23
    }
    if args[0] == "detached-child" || args[0] == "child" || args[0] == "ignore-term" {
        if args[0] == "detached-child" {
            let sid = if OperatingSystem.IsMacOS() { FixtureNative.MacSetSid() } else { FixtureNative.LinuxSetSid() }
            if sid != Environment.ProcessId {
                return 3
            }
        }
        using let ignore = if args[0] == "ignore-term" || args[0] == "detached-child" {
            PosixSignalRegistration.Create(PosixSignal.SIGTERM, ctx -> { ctx.Cancel = true })
        } else { nil }
        Console.WriteLine(Environment.ProcessId)
        if args.Length > 1 {
            using let release = NamedPipeClientStream(".", args[1], PipeDirection.In,
                                                      PipeOptions.Asynchronous | PipeOptions.CurrentUserOnly)
            await release.ConnectAsync()
            let marker = []byte{0}
            if await release.ReadAsync(marker.AsMemory()) != 1 || marker[0] != 1 {
                return 4
            }
            Console.WriteLine("orphan stdout")
        }
        await Task.Delay(Timeout.Infinite)
    }
    if args[0] == "self-test" && OperatingSystem.IsLinux() {
        using let watchdog = CancellationTokenSource(TimeSpan.FromSeconds(15))
        // Keep the drain deadline independent of the startup and exit watchdog.
        using let pumps = CancellationTokenSource()
        let start = Self()
        start.ArgumentList.Add("orphan")
        start.ArgumentList.Add("detach")
        let host = Self()
        let run = await ProcessContainment.StartAsync(ContainmentLaunch(start.FileName, start.ArgumentList),
                                                       ContainmentLaunch(host.FileName, host.ArgumentList), watchdog.Token)
        try {
            using let output = StreamReader(run.StandardOutput)
            let stderr = run.StandardError.CopyToAsync(Stream.Null, pumps.Token)
            let ready = await output.ReadLineAsync(watchdog.Token)
            if !Int32.TryParse(ready, out let pid) {
                return 4
            }
            run.StandardInput.Dispose()
            let exitCode = await run.WaitForExitAsync(watchdog.Token)
            let members = await run.GetLiveMembersAsync()
            if exitCode != 23 || members.Count != 1 || members[0] != pid {
                return 5
            }
            let rest = output.ReadToEndAsync(pumps.Token)
            await run.TerminateAsync(TimeSpan.Zero)
            if !await run.DrainOutputAsync(rest, stderr, FixtureWatchdog.Timeout) {
                Console.Error.WriteLine("containment NativeAOT self-test timed out draining stdout and stderr")
                return 6
            }
            Console.WriteLine("containment NativeAOT self-test passed")
            return 0
        } finally {
            await pumps.CancelAsync()
            await run.DisposeAsync()
        }
    }
    return 2
}

async func CheckShortSocketsAsync(helper string, mode string) Task[int32] {
    let mask = 0x92u // 0222
    Console.Error.WriteLine("socket-umask ($mode): setting up the fixture")
    let previous = FixtureNative.SetUmask(mask)
    try {
        let env = []KeyValuePair[string, string?]{
            KeyValuePair[string, string?]("DOTNET_ROOT", Path.GetDirectoryName(Environment.ProcessPath!!))
        }
        let launch = ContainmentLaunch(helper, environment: env)
        if mode == "probe" {
            Console.Error.WriteLine("socket-umask (probe): opening the helper image")
            using let image = ExecutableImage.Open(helper)
            let owner = ContainmentLaunch(helper, []string{"probe-socket-owner"}, environment: env)
            owner.BindImage(image.Identity)
            Console.Error.WriteLine("socket-umask (probe): connecting and waiting for the version reply")
            // The product bounds probe connection and exchange with one 18-second deadline.
            let reply = ContainmentProbe.Run(launch, owner, image.Identity)
            if reply != "${ProcessContainment.SupervisorArgument} ${BuildIdentity.Version}\n" {
                throw IOException("The probe did not return the expected version; got: ${reply ?? "<nil: deadline or owner failure>"}")
            }
        } else if mode == "supervisor" {
            Console.Error.WriteLine("socket-umask (supervisor): starting and connecting the driver")
            // Startup (10 s) and cleanup (12 s) leave cold-start headroom under the 30 s watchdog.
            using let deadline = CancellationTokenSource(TimeSpan.FromSeconds(10))
            let driver = ContainmentLaunch(helper, []string{"normal"}, environment: env)
            let child = await ProcessContainment.StartAsync(driver, launch, deadline.Token, Path.GetTempPath())
            var unlinkFailure Exception? = nil
            try {
                Console.Error.WriteLine("socket-umask (supervisor): checking that the connected sockets were unlinked")
                let directory = Path.GetDirectoryName(helper)!!
                let socketDirectory = File.ReadAllText(Path.Combine(directory, "supervisor-socket-directory"))
                if Directory.Exists(socketDirectory) {
                    throw IOException("The supervisor socket directory still exists after the driver connected.")
                }
            } catch (error Exception) {
                unlinkFailure = error
                rethrow
            } finally {
                Console.Error.WriteLine("socket-umask (supervisor): terminating the driver and releasing the supervisor")
                // The driver is waiting on stdin; skip the cooperative grace period.
                try {
                    await child.DisposeAsync(TimeSpan.Zero).AsTask().WaitAsync(TimeSpan.FromSeconds(12))
                } catch (error Exception) when unlinkFailure != nil {
                    Console.Error.WriteLine("socket-umask (supervisor): cleanup also failed: $error")
                }
            }
        } else {
            throw ArgumentException("Unknown socket-umask mode: $mode")
        }
        if FixtureNative.SetUmask(mask) != mask {
            throw IOException("The socket operation did not preserve the restrictive umask.")
        }
        Console.Error.WriteLine("socket-umask ($mode): completed")
        return 0
    } catch (error Exception) {
        Console.Error.WriteLine("socket-umask ($mode) failed: $error")
        return 1
    } finally {
        let _ = FixtureNative.SetUmask(previous)
    }
}

func Self() ProcessStartInfo {
    let exe = Environment.ProcessPath ?? throw InvalidOperationException()
    let start = ProcessStartInfo(exe)
    if String.Equals(Path.GetFileNameWithoutExtension(exe), "dotnet", StringComparison.OrdinalIgnoreCase) {
        start.ArgumentList.Add(Path.Combine(AppContext.BaseDirectory, "ContainmentFixture.dll"))
    }
    return start
}

func RecordHelperEnvironment(name string) {
    let names = List[string]()
    for key in Environment.GetEnvironmentVariables().Keys {
        if let text = key as string { names.Add(text) }
    }
    File.WriteAllLines(Path.Combine(AppContext.BaseDirectory, name), names)
    let handlePath = Path.Combine(AppContext.BaseDirectory, "probe-handle")
    if OperatingSystem.IsWindows() && File.Exists(handlePath) {
        let fields = File.ReadAllLines(handlePath)
        if FixtureNative.HandleNamesFile(nint(int64.Parse(fields[0])), fields[1]) {
            File.WriteAllText(Path.Combine(AppContext.BaseDirectory, "unexpected-handle"), "")
        }
    }
}

// The product's probe deadlines and the test's watchdog end these waits first.
// Matches TestWatchdog.Timeout, which this trimmed fixture cannot reference.
internal shared class FixtureWatchdog {
    internal let Timeout TimeSpan = TimeSpan.FromSeconds(30)
}

// Several modes detach from their parent and wait indefinitely for the product or the test to end
// them. Bound every mode by its own deadline, so a containment regression or failed test cleanup
// cannot leak a fixture. Parent death cannot bound them: the orphan modes must outlive their parent.
internal shared class FixtureLifetime {
    internal let Variable string = "GALAXY_CONTAINMENT_FIXTURE_LIFETIME_MS"
    internal let ExitCode int32 = 124
    // Outlives the hang mode, the product's probe deadlines and the test watchdogs under load.
    private let Default TimeSpan = TimeSpan.FromMinutes(3)

    internal func Arm() {
        let configured = Environment.GetEnvironmentVariable(Variable)
        let lifetime = if Int32.TryParse(configured, out let milliseconds) && milliseconds > 0 {
            TimeSpan.FromMilliseconds(milliseconds)
        } else { Default }
        let thread = Thread(() -> {
            Thread.Sleep(lifetime)
            Environment.Exit(ExitCode)
        })
        thread.IsBackground = true
        thread.Name = "containment-fixture-lifetime"
        thread.Start()
    }
}

internal shared class FixtureNative {
    internal func HandleNamesFile(handle nint, path string) bool {
        let buffer = Marshal.AllocHGlobal(65536)
        try {
            let length = FinalPath(handle, buffer, 32768, 0)
            return length != 0 && length < 32768 &&
                string.Equals(Marshal.PtrToStringUni(buffer, int32(length)), "\\\\?\\$path", StringComparison.OrdinalIgnoreCase)
        } finally {
            Marshal.FreeHGlobal(buffer)
        }
    }

    internal func MakeFifo(path string) {
        let input = Marshal.StringToCoTaskMemUTF8(path)
        try {
            let result = if OperatingSystem.IsMacOS() { MacMkFifo(input, uint16(0x180)) } else { LinuxMkFifo(input, 0x180u) }
            if result != 0 { throw IOException("Cannot create FIFO at '$path' (errno ${Marshal.GetLastPInvokeError()}).") }
        } finally {
            Marshal.FreeCoTaskMem(input)
        }
    }

    @DllImport("libc", EntryPoint: "setsid")
    internal func LinuxSetSid() int32;
    @DllImport("libc", EntryPoint: "signal")
    internal func LinuxSignal(number int32, disposition nint) nint;
    @DllImport("libc", EntryPoint: "kill", SetLastError: true)
    internal func LinuxKill(pid int32, signal int32) int32;
    @DllImport("libc", EntryPoint: "getpgrp")
    internal func LinuxGetProcessGroup() int32;
    internal func SetUmask(mode uint32) uint32 ->
        if OperatingSystem.IsMacOS() { uint32(MacUmask(uint16(mode))) } else { LinuxUmask(mode) }
    @DllImport("libc", EntryPoint: "umask")
    private func LinuxUmask(mode uint32) uint32;
    @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "umask")
    private func MacUmask(mode uint16) uint16;
    @DllImport("kernel32.dll", EntryPoint: "GetHandleInformation")
    internal func GetHandleInformation(handle nint, out flags uint32) int32;
    @DllImport("kernel32.dll", EntryPoint: "SetHandleInformation", ExactSpelling: true)
    internal func SetHandleInformation(handle nint, mask uint32, flags uint32) int32;
    @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "setsid")
    internal func MacSetSid() int32;
    @DllImport("libc", EntryPoint: "mkfifo", SetLastError: true)
    private func LinuxMkFifo(path nint, mode uint32) int32;
    @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "mkfifo", SetLastError: true)
    private func MacMkFifo(path nint, mode uint16) int32;
    @DllImport("kernel32.dll", EntryPoint: "GetFinalPathNameByHandleW", ExactSpelling: true)
    private func FinalPath(handle nint, path nint, capacity uint32, flags uint32) uint32;
}
