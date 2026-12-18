package Galaxy.Base.Processes

import System
import System.Collections.Generic
import System.ComponentModel
import System.Diagnostics
import System.Globalization
import System.IO
import System.IO.Pipes
import System.Runtime.ExceptionServices
import System.Runtime.InteropServices
import System.Security.Cryptography
import System.Text
import System.Threading
import System.Threading.Tasks

internal class UnixContainment : ContainmentBackend {
    private let host Process
    private let pipe NamedPipeServerStream
    private let input NamedPipeServerStream
    private let output NamedPipeServerStream
    private let error NamedPipeServerStream
    private let reader StreamReader
    private let writer StreamWriter
    private let pid int32
    private var released bool

    private init(host Process, pipe NamedPipeServerStream, input NamedPipeServerStream, output NamedPipeServerStream,
                 error NamedPipeServerStream, reader StreamReader, writer StreamWriter, pid int32) {
        this.host = host
        this.pipe = pipe
        this.input = input
        this.output = output
        this.error = error
        this.reader = reader
        this.writer = writer
        this.pid = pid
    }

    public prop RootPid int32 { get { return pid } }
    public prop StandardInput Stream -> input
    public prop StandardOutput Stream -> output
    public prop StandardError Stream -> error
    public prop Limitation string? {
        get {
            return if OperatingSystem.IsMacOS() {
                "macOS containment is best effort: descendants can detach before the launcher observes them."
            } else { nil }
        }
    }

    private func RequestAsync(command string) Task[string] {
        let deadline = CancellationTokenSource(TimeSpan.FromSeconds(5))
        return FinishRequestAsync(ExchangeAsync(command, deadline.Token), deadline)
    }

    private async func ExchangeAsync(command string, token CancellationToken) Task[string] {
        await writer.WriteLineAsync(command.AsMemory(), token)
        return await ReadReplyAsync(reader, token)
    }

    private async func FinishRequestAsync(request Task[string], timeout CancellationTokenSource) Task[string] {
        using let deadline = timeout
        try {
            return await request
        } catch (Exception) {
            // EOF tells the isolated supervisor to hard-kill and reap its tree.
            pipe.Dispose()
            rethrow
        }
    }

    public async func SnapshotAsync() Task[ContainmentSnapshot] {
        let fields = (await RequestAsync("list")).Split(' ')
        let members = List[int32]()
        let suspected = List[int32]()
        for i in 1 ... (fields.Length - 1) {
            if fields[i].StartsWith('?') {
                suspected.Add(Int32.Parse(fields[i].Substring(1), CultureInfo.InvariantCulture))
            } else {
                members.Add(Int32.Parse(fields[i], CultureInfo.InvariantCulture))
            }
        }
        let exitCode int32? = if fields[0] == "-" { nil } else { Int32.Parse(fields[0], CultureInfo.InvariantCulture) }
        return ContainmentSnapshot(exitCode, members, fields[fields.Length - 1] == "+", suspected)
    }

    public async func SignalAsync(hard bool) Task {
        let _ = await RequestAsync(if hard { "kill" } else { "term" })
    }

    public func ReleaseAsync() Task {
        if released {
            return Task.CompletedTask
        }
        released = true
        pipe.Dispose()
        reader.Dispose()
        input.Dispose()
        output.Dispose()
        error.Dispose()
        return WaitForSupervisorAsync(host, true)
    }

    shared {
        internal func StartAsync(driver ProcessStartInfo, hostStart ProcessStartInfo,
                                      token CancellationToken) Task[ContainmentBackend] {
            let pipeName = "gx-pc-${Convert.ToHexString(RandomNumberGenerator.GetBytes(12))}"
            let launch = PrepareHost(hostStart, pipeName)
            let pipes = UnixServerChannels.Create(pipeName)
            let deadline = CancellationTokenSource.CreateLinkedTokenSource(token)
            deadline.CancelAfter(TimeSpan.FromSeconds(5))
            var host Process
            try {
                host = Process.Start(launch) ?? throw InvalidOperationException("Failed to start containment supervisor.")
            } catch (Exception) {
                pipes.Dispose()
                deadline.Dispose()
                rethrow
            }
            return FinishStartAsync(HandshakeAsync(driver, host, pipes, deadline.Token), host, pipes, deadline)
        }

        internal func PrepareHost(source ProcessStartInfo, pipeName string) ProcessStartInfo {
            if source.Arguments.Length != 0 || source.UseShellExecute || source.RedirectStandardInput ||
                source.RedirectStandardOutput || source.RedirectStandardError {
                throw ArgumentException("The supervisor host requires direct launch using ArgumentList.")
            }
            let launch = ProcessStartInfo(source.FileName)
            launch.WorkingDirectory = source.WorkingDirectory
            launch.CreateNoWindow = source.CreateNoWindow
            launch.Environment.Clear()
            for entry in source.Environment {
                launch.Environment[entry.Key] = entry.Value
            }
            for arg in source.ArgumentList {
                launch.ArgumentList.Add(arg)
            }
            launch.ArgumentList.Add(ProcessContainment.UnixSupervisorArgument)
            launch.ArgumentList.Add(pipeName)
            return launch
        }

        private async func HandshakeAsync(driver ProcessStartInfo, host Process, pipes UnixServerChannels,
                                          token CancellationToken) Task[ContainmentBackend] {
            await pipes.Control.WaitForConnectionAsync(token)
            await pipes.Input.WaitForConnectionAsync(token)
            await pipes.Output.WaitForConnectionAsync(token)
            await pipes.Error.WaitForConnectionAsync(token)
            let reader = StreamReader(pipes.Control, Encoding.UTF8, false, 4096, true)
            let writer = StreamWriter(pipes.Control, UTF8Encoding(false), 4096, true)
            writer.AutoFlush = true
            await writer.WriteLineAsync(Encode(driver).AsMemory(), token)
            let pid = Int32.Parse(await ReadReplyAsync(reader, token), CultureInfo.InvariantCulture)
            return UnixContainment(host, pipes.Control, pipes.Input, pipes.Output, pipes.Error, reader, writer, pid)
        }

        private async func FinishStartAsync(start Task[ContainmentBackend], host Process, pipes UnixServerChannels,
                                            deadline CancellationTokenSource) Task[ContainmentBackend] {
            var failure Exception
            try {
                return await start
            } catch (ex Exception) {
                failure = ex
            } finally {
                deadline.Dispose()
            }
            // EOF forces cleanup if cancellation raced the actual driver spawn.
            pipes.Dispose()
            await WaitForSupervisorAsync(host, false)
            ExceptionDispatchInfo.Throw(failure)
            throw UnreachableException()
        }

        private func WaitForSupervisorAsync(host Process, confirm bool) Task {
            let timeout = CancellationTokenSource(TimeSpan.FromSeconds(6))
            return FinishSupervisorExitAsync(host.WaitForExitAsync(timeout.Token), host, timeout, confirm)
        }

        private async func FinishSupervisorExitAsync(exit Task, host Process, timeout CancellationTokenSource,
                                                     confirm bool) Task {
            using let process = host
            using let deadline = timeout
            await exit
            if confirm && process.ExitCode != 0 {
                throw IOException("The containment supervisor could not confirm cleanup.")
            }
        }

        private func Client(name string, direction PipeDirection) NamedPipeClientStream {
            return NamedPipeClientStream(".", name, direction, PipeOptions.Asynchronous | PipeOptions.CurrentUserOnly)
        }

        private async func ReadReplyAsync(reader StreamReader, token CancellationToken) Task[string] {
            let reply = await reader.ReadLineAsync(token)
            if reply == nil {
                throw IOException("The containment supervisor disconnected.")
            }
            if reply.StartsWith("error:", StringComparison.Ordinal) {
                throw IOException(reply.Substring(6))
            }
            return reply
        }

        private func Encode(driver ProcessStartInfo) string {
            let directory = if driver.WorkingDirectory.Length == 0 { Directory.GetCurrentDirectory() }
                            else { Path.GetFullPath(driver.WorkingDirectory) }
            let fields = List[string]{driver.FileName, directory,
                                     driver.ArgumentList.Count.ToString(CultureInfo.InvariantCulture)}
            fields.AddRange(driver.ArgumentList)
            for entry in driver.Environment {
                if let value = entry.Value {
                    fields.Add("${entry.Key}=$value")
                }
            }
            let encoded = List[string]()
            for field in fields {
                encoded.Add(Convert.ToBase64String(Encoding.UTF8.GetBytes(field)))
            }
            return String.Join('\t', encoded)
        }

        internal func SuperviseAsync(pipeName string) Task[int32] {
            let (tree, code) = RunSupervisor(pipeName)
            if let running = tree {
                return FinishTreeAsync(running.CleanupAsync(), running, code)
            }
            return Task.FromResult(code)
        }

        private async func FinishTreeAsync(cleanup Task, tree UnixTree, code int32) Task[int32] {
            using let owned = tree
            await cleanup
            return code
        }

        // Only the dedicated supervisor's entrypoint calls this blocking
        // control loop; it never runs in the owning application's ThreadPool.
        private func RunSupervisor(pipeName string) (UnixTree?, int32) {
            if UnixSpawnNative.SetSid() == -1 {
                throw Win32Exception(Marshal.GetLastPInvokeError(), "Could not detach the containment supervisor.")
            }
            using let pipe = Client(pipeName, PipeDirection.InOut)
            using let input = Client("$pipeName-i", PipeDirection.In)
            using let output = Client("$pipeName-o", PipeDirection.Out)
            using let error = Client("$pipeName-e", PipeDirection.Out)
            pipe.Connect(5000)
            input.Connect(5000)
            output.Connect(5000)
            error.Connect(5000)
            using let reader = StreamReader(pipe, Encoding.UTF8, false, 4096, true)
            let writer = StreamWriter(pipe, UTF8Encoding(false), 4096, true)
            writer.AutoFlush = true
            let request = reader.ReadLine()
            if request == nil {
                return (nil, 0)
            }
            var tree UnixTree
            try {
                tree = StartTree(request, input, output, error)
            } catch (ex Exception) {
                try {
                    writer.WriteLine("error:${ex.Message.Replace('\n', ' ').Replace('\r', ' ')}")
                } catch (IOException) { }
                return (nil, 1)
            }
            try {
                // The driver owns the only remaining write endpoints for stdout/stderr.
                input.Dispose()
                output.Dispose()
                error.Dispose()
                Serve(tree, reader, writer)
                return (tree, 0)
            } catch (ex Exception) {
                try {
                    writer.WriteLine("error:${ex.Message.Replace('\n', ' ').Replace('\r', ' ')}")
                } catch (IOException) { }
                return (tree, 1)
            }
        }

        private func StartTree(request string, input NamedPipeClientStream, output NamedPipeClientStream,
                               error NamedPipeClientStream) UnixTree {
            let fields = request.Split('\t')
            for i in 0 ... fields.Length {
                fields[i] = Encoding.UTF8.GetString(Convert.FromBase64String(fields[i]))
            }
            let count = Int32.Parse(fields[2], CultureInfo.InvariantCulture)
            let argv = List[string]{fields[0]}
            let env = List[string]()
            for i in 3 ... fields.Length {
                if i < 3 + count {
                    argv.Add(fields[i])
                } else {
                    env.Add(fields[i])
                }
            }
            return UnixTree.Start(argv, env, fields[1], int32(input.SafePipeHandle.DangerousGetHandle()),
                                  int32(output.SafePipeHandle.DangerousGetHandle()), int32(error.SafePipeHandle.DangerousGetHandle()))
        }

        private func Serve(tree UnixTree, reader StreamReader, writer StreamWriter) {
            tree.Refresh()
            using let observation = UnixObservation(tree)
            writer.WriteLine(tree.RootPid.ToString(CultureInfo.InvariantCulture))
            for {
                let command = reader.ReadLine()
                if command == nil {
                    return
                }
                writer.WriteLine(observation.Handle(command))
            }
        }
    }
}

internal class UnixObservation : IDisposable {
    private let gate object = Object()
    private let tree UnixTree
    private let timer Timer
    private var stopped bool
    private var failure Exception?

    internal init(tree UnixTree) {
        this.tree = tree
        timer = Timer(_ -> Observe(), nil, 20, 20)
    }

    internal func Handle(command string) string {
        lock gate {
            if let error = failure {
                throw IOException("Could not observe the containment tree.", error)
            }
            tree.Refresh()
            if command == "list" {
                return tree.FormatSnapshot()
            }
            if command == "term" || command == "kill" {
                tree.Signal(if command == "kill" { 9 } else { 15 })
                return "ok"
            }
            throw IOException("Unknown containment supervisor request.")
        }
    }

    private func Observe() {
        lock gate {
            if stopped || failure != nil {
                return
            }
            try {
                tree.ObserveIdle()
            } catch (ex Exception) {
                failure = ex
            }
        }
    }

    public func Dispose() {
        lock gate {
            stopped = true
        }
        timer.Dispose()
    }
}

internal class UnixServerChannels : IDisposable {
    internal let Control NamedPipeServerStream
    internal let Input NamedPipeServerStream
    internal let Output NamedPipeServerStream
    internal let Error NamedPipeServerStream

    private init(control NamedPipeServerStream, input NamedPipeServerStream,
                 output NamedPipeServerStream, error NamedPipeServerStream) {
        Control = control
        Input = input
        Output = output
        Error = error
    }

    public func Dispose() {
        Control.Dispose()
        Input.Dispose()
        Output.Dispose()
        Error.Dispose()
    }

    shared {
        internal func Create(name string) UnixServerChannels {
            let control = Server(name, PipeDirection.InOut)
            var input NamedPipeServerStream? = nil
            var output NamedPipeServerStream? = nil
            var error NamedPipeServerStream? = nil
            try {
                input = Server("$name-i", PipeDirection.Out)
                output = Server("$name-o", PipeDirection.In)
                error = Server("$name-e", PipeDirection.In)
                return UnixServerChannels(control, input, output, error)
            } catch (Exception) {
                control.Dispose()
                input?.Dispose()
                output?.Dispose()
                error?.Dispose()
                rethrow
            }
        }

        private func Server(name string, direction PipeDirection) NamedPipeServerStream {
            return NamedPipeServerStream(name, direction, 1, PipeTransmissionMode.Byte,
                                         PipeOptions.Asynchronous | PipeOptions.CurrentUserOnly)
        }
    }
}

internal shared class UnixSpawnNative {
    internal func AttrInit(attrs nint) int32 -> if OperatingSystem.IsMacOS() { MacAttrInit(attrs) } else { LinuxAttrInit(attrs) }
    internal func AttrDestroy(attrs nint) int32 -> if OperatingSystem.IsMacOS() { MacAttrDestroy(attrs) } else { LinuxAttrDestroy(attrs) }
    internal func AttrFlags(attrs nint, flags int16) int32 -> if OperatingSystem.IsMacOS() { MacAttrFlags(attrs, flags) } else { LinuxAttrFlags(attrs, flags) }
    internal func ActionsInit(actions nint) int32 -> if OperatingSystem.IsMacOS() { MacActionsInit(actions) } else { LinuxActionsInit(actions) }
    internal func ActionsDestroy(actions nint) int32 -> if OperatingSystem.IsMacOS() { MacActionsDestroy(actions) } else { LinuxActionsDestroy(actions) }
    internal func AddDup2(actions nint, source int32, destination int32) int32 {
        return if OperatingSystem.IsMacOS() { MacAddDup2(actions, source, destination) } else { LinuxAddDup2(actions, source, destination) }
    }
    internal func AddChdir(actions nint, path nint) int32 -> if OperatingSystem.IsMacOS() { MacAddChdir(actions, path) } else { LinuxAddChdir(actions, path) }
    internal func Spawn(out pid int32, file nint, actions nint, attrs nint, argv nint, env nint) int32 {
        return if OperatingSystem.IsMacOS() { MacSpawn(out pid, file, actions, attrs, argv, env) }
               else { LinuxSpawn(out pid, file, actions, attrs, argv, env) }
    }
    internal func SetSid() int32 -> if OperatingSystem.IsMacOS() { MacSetSid() } else { LinuxSetSid() }
    internal func WaitPid(pid int32, out status int32, flags int32) int32 {
        return if OperatingSystem.IsMacOS() { MacWaitPid(pid, out status, flags) } else { LinuxWaitPid(pid, out status, flags) }
    }
    internal func Kill(pid int32, signal int32) int32 -> if OperatingSystem.IsMacOS() { MacKill(pid, signal) } else { LinuxKill(pid, signal) }

    @DllImport("libc", EntryPoint: "posix_spawnattr_init")
    private func LinuxAttrInit(attrs nint) int32;
    @DllImport("libc", EntryPoint: "posix_spawnattr_destroy")
    private func LinuxAttrDestroy(attrs nint) int32;
    @DllImport("libc", EntryPoint: "posix_spawnattr_setflags")
    private func LinuxAttrFlags(attrs nint, flags int16) int32;
    @DllImport("libc", EntryPoint: "posix_spawn_file_actions_init")
    private func LinuxActionsInit(actions nint) int32;
    @DllImport("libc", EntryPoint: "posix_spawn_file_actions_destroy")
    private func LinuxActionsDestroy(actions nint) int32;
    @DllImport("libc", EntryPoint: "posix_spawn_file_actions_adddup2")
    private func LinuxAddDup2(actions nint, source int32, destination int32) int32;
    @DllImport("libc", EntryPoint: "posix_spawn_file_actions_addchdir_np")
    private func LinuxAddChdir(actions nint, path nint) int32;
    @DllImport("libc", EntryPoint: "posix_spawnp")
    private func LinuxSpawn(out pid int32, file nint, actions nint, attrs nint, argv nint, env nint) int32;
    @DllImport("libc", EntryPoint: "close", SetLastError: true)
    internal func Close(fd int32) int32;
    @DllImport("libc", EntryPoint: "setsid", SetLastError: true)
    private func LinuxSetSid() int32;
    @DllImport("libc", EntryPoint: "waitpid", SetLastError: true)
    private func LinuxWaitPid(pid int32, out status int32, flags int32) int32;
    @DllImport("libc", EntryPoint: "kill", SetLastError: true)
    private func LinuxKill(pid int32, signal int32) int32;
    @DllImport("libc", EntryPoint: "prctl", SetLastError: true)
    internal func Prctl(operation int32, value nuint, arg3 nuint, arg4 nuint, arg5 nuint) int32;
    @DllImport("libc", EntryPoint: "getpid")
    internal func GetPid() int32;
    @DllImport("libc", EntryPoint: "syscall", SetLastError: true)
    internal func Syscall(number nint, arg1 nint, arg2 nint, arg3 nint, arg4 nint) nint;

    @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "posix_spawnattr_init")
    private func MacAttrInit(attrs nint) int32;
    @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "posix_spawnattr_destroy")
    private func MacAttrDestroy(attrs nint) int32;
    @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "posix_spawnattr_setflags")
    private func MacAttrFlags(attrs nint, flags int16) int32;
    @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "posix_spawn_file_actions_init")
    private func MacActionsInit(actions nint) int32;
    @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "posix_spawn_file_actions_destroy")
    private func MacActionsDestroy(actions nint) int32;
    @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "posix_spawn_file_actions_adddup2")
    private func MacAddDup2(actions nint, source int32, destination int32) int32;
    @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "posix_spawn_file_actions_addchdir_np")
    private func MacAddChdir(actions nint, path nint) int32;
    @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "posix_spawnp")
    private func MacSpawn(out pid int32, file nint, actions nint, attrs nint, argv nint, env nint) int32;
    @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "setsid", SetLastError: true)
    private func MacSetSid() int32;
    @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "waitpid", SetLastError: true)
    private func MacWaitPid(pid int32, out status int32, flags int32) int32;
    @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "waitid", SetLastError: true)
    internal func MacWaitId(type int32, pid uint32, info nint, flags int32) int32;
    @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "kill", SetLastError: true)
    private func MacKill(pid int32, signal int32) int32;
    @DllImport("/usr/lib/libproc.dylib", EntryPoint: "proc_listchildpids", SetLastError: true)
    internal func MacListChildren(pid int32, buffer nint, size int32) int32;
    @DllImport("/usr/lib/libproc.dylib", EntryPoint: "proc_listpids", SetLastError: true)
    internal func MacListPids(type uint32, typeInfo uint32, buffer nint, size int32) int32;
    @DllImport("/usr/lib/libproc.dylib", EntryPoint: "proc_pidinfo", SetLastError: true)
    internal func MacPidInfo(pid int32, flavor int32, arg uint64, buffer nint, size int32) int32;
}
