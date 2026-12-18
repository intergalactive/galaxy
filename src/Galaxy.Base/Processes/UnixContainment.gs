package Galaxy.Base.Processes

import System
import System.Collections.Generic
import System.ComponentModel
import System.Diagnostics
import System.Globalization
import System.IO
import System.IO.Pipes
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

    private async func RequestAsync(command string) Task[string] {
        using let deadline = CancellationTokenSource(TimeSpan.FromSeconds(5))
        try {
            await writer.WriteLineAsync(command.AsMemory(), deadline.Token)
            return await ReadReplyAsync(reader, deadline.Token)
        } catch (Exception) {
            // EOF tells the isolated supervisor to hard-kill and reap its tree.
            pipe.Dispose()
            rethrow
        }
    }

    public async func SnapshotAsync() Task[ContainmentSnapshot] {
        let fields = (await RequestAsync("list")).Split(' ')
        let members = List[int32]()
        for i in 1 ... (fields.Length - 1) {
            members.Add(Int32.Parse(fields[i], CultureInfo.InvariantCulture))
        }
        let exitCode int32? = if fields[0] == "-" { nil } else { Int32.Parse(fields[0], CultureInfo.InvariantCulture) }
        return ContainmentSnapshot(exitCode, members, fields[fields.Length - 1] == "+")
    }

    public async func SignalAsync(hard bool) Task {
        let _ = await RequestAsync(if hard { "kill" } else { "term" })
    }

    public async func ReleaseAsync() Task {
        if released {
            return
        }
        released = true
        pipe.Dispose()
        try {
            using let deadline = CancellationTokenSource(TimeSpan.FromSeconds(6))
            await host.WaitForExitAsync(deadline.Token)
            if host.ExitCode != 0 {
                throw IOException("The containment supervisor could not confirm cleanup.")
            }
        } finally {
            reader.Dispose()
            input.Dispose()
            output.Dispose()
            error.Dispose()
            host.Dispose()
        }
    }

    shared {
        internal async func StartAsync(driver ProcessStartInfo, hostStart ProcessStartInfo,
                                      token CancellationToken) Task[ContainmentBackend] {
            let pipeName = "gx-pc-${Convert.ToHexString(RandomNumberGenerator.GetBytes(12))}"
            let pipe = Server(pipeName, PipeDirection.InOut)
            var input NamedPipeServerStream? = nil
            var output NamedPipeServerStream? = nil
            var error NamedPipeServerStream? = nil
            var host Process? = nil
            try {
                if hostStart.Arguments.Length != 0 || hostStart.UseShellExecute || hostStart.RedirectStandardInput ||
                    hostStart.RedirectStandardOutput || hostStart.RedirectStandardError {
                    throw ArgumentException("The supervisor host requires direct launch using ArgumentList.")
                }
                input = Server("$pipeName-i", PipeDirection.Out)
                output = Server("$pipeName-o", PipeDirection.In)
                error = Server("$pipeName-e", PipeDirection.In)
                hostStart.ArgumentList.Add(ProcessContainment.UnixSupervisorArgument)
                hostStart.ArgumentList.Add(pipeName)
                try {
                    host = Process.Start(hostStart) ?? throw InvalidOperationException("Failed to start containment supervisor.")
                } finally {
                    hostStart.ArgumentList.RemoveAt(hostStart.ArgumentList.Count - 1)
                    hostStart.ArgumentList.RemoveAt(hostStart.ArgumentList.Count - 1)
                }
                using let deadline = CancellationTokenSource.CreateLinkedTokenSource(token)
                deadline.CancelAfter(TimeSpan.FromSeconds(5))
                await Task.WhenAll(pipe.WaitForConnectionAsync(deadline.Token), input.WaitForConnectionAsync(deadline.Token),
                                   output.WaitForConnectionAsync(deadline.Token), error.WaitForConnectionAsync(deadline.Token))
                let reader = StreamReader(pipe, Encoding.UTF8, false, 4096, true)
                let writer = StreamWriter(pipe, UTF8Encoding(false), 4096, true)
                writer.AutoFlush = true
                await writer.WriteLineAsync(Encode(driver).AsMemory(), deadline.Token)
                let pid = Int32.Parse(await ReadReplyAsync(reader, deadline.Token), CultureInfo.InvariantCulture)
                return UnixContainment(host, pipe, input, output, error, reader, writer, pid)
            } catch (failure Exception) {
                pipe.Dispose()
                input?.Dispose()
                output?.Dispose()
                error?.Dispose()
                if let launched = host {
                    // Closing the control pipe is the cleanup path even when
                    // cancellation races driver launch. Do not kill the subreaper.
                    using let cleanup = CancellationTokenSource(TimeSpan.FromSeconds(6))
                    try {
                        await launched.WaitForExitAsync(cleanup.Token)
                    } catch (OperationCanceledException) when cleanup.IsCancellationRequested {
                        throw TimeoutException("Could not confirm supervisor exit after failed launch.", failure)
                    } finally {
                        launched.Dispose()
                    }
                }
                rethrow
            }
        }

        private func Server(name string, direction PipeDirection) NamedPipeServerStream {
            return NamedPipeServerStream(name, direction, 1, PipeTransmissionMode.Byte,
                                         PipeOptions.Asynchronous | PipeOptions.CurrentUserOnly)
        }

        private func Client(name string, direction PipeDirection) NamedPipeClientStream {
            return NamedPipeClientStream(".", name, direction, PipeOptions.Asynchronous | PipeOptions.CurrentUserOnly)
        }

        private async func ReadReplyAsync(reader StreamReader, token CancellationToken) Task[string] {
            using let deadline = CancellationTokenSource.CreateLinkedTokenSource(token)
            deadline.CancelAfter(TimeSpan.FromSeconds(5))
            let reply = await reader.ReadLineAsync(deadline.Token)
            if reply == nil {
                throw IOException("The containment supervisor disconnected.")
            }
            if reply.StartsWith("error:", StringComparison.Ordinal) {
                throw IOException(reply.Substring(6))
            }
            return reply
        }

        private func Encode(driver ProcessStartInfo) string {
            let fields = List[string]{driver.FileName, driver.WorkingDirectory,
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

        internal async func SuperviseAsync(pipeName string) Task[int32] {
            if UnixSpawnNative.SetSid() == -1 {
                throw Win32Exception(Marshal.GetLastPInvokeError(), "Could not detach the containment supervisor.")
            }
            using let pipe = Client(pipeName, PipeDirection.InOut)
            using let input = Client("$pipeName-i", PipeDirection.In)
            using let output = Client("$pipeName-o", PipeDirection.Out)
            using let error = Client("$pipeName-e", PipeDirection.Out)
            await Task.WhenAll(pipe.ConnectAsync(5000), input.ConnectAsync(5000),
                               output.ConnectAsync(5000), error.ConnectAsync(5000))
            using let reader = StreamReader(pipe, Encoding.UTF8, false, 4096, true)
            using let writer = StreamWriter(pipe, UTF8Encoding(false), 4096, true)
            writer.AutoFlush = true
            var tree UnixTree? = nil
            var failed = false
            try {
                let request = await reader.ReadLineAsync()
                if request == nil {
                    return 0
                }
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
                tree = UnixTree.Start(argv, env, fields[1], int32(input.SafePipeHandle.DangerousGetHandle()),
                                      int32(output.SafePipeHandle.DangerousGetHandle()),
                                      int32(error.SafePipeHandle.DangerousGetHandle()))
                // The driver owns the only remaining write endpoints for stdout/stderr.
                input.Dispose()
                output.Dispose()
                error.Dispose()
                tree.Refresh()
                await writer.WriteLineAsync(tree.RootPid.ToString(CultureInfo.InvariantCulture))
                await ServeAsync(tree, reader, writer)
            } catch (IOException) when tree != nil {
                // A disconnected owner is equivalent to disposal.
            } catch (ex Exception) {
                failed = true
                if tree == nil {
                    try {
                        await writer.WriteLineAsync("error:${ex.Message.Replace('\n', ' ').Replace('\r', ' ')}")
                    } catch (IOException) { }
                }
            } finally {
                if let running = tree {
                    try {
                        await running.CleanupAsync()
                    } finally {
                        running.Dispose()
                    }
                }
            }
            return if failed { 1 } else { 0 }
        }

        private async func ServeAsync(tree UnixTree, reader StreamReader, writer StreamWriter) Task {
            let gate = Object()
            using let stop = CancellationTokenSource()
            let observer = if OperatingSystem.IsMacOS() { ObserveAsync(tree, gate, stop.Token) } else { Task.CompletedTask }
            try {
                for {
                    let command = await reader.ReadLineAsync()
                    if command == nil {
                        return
                    }
                    var reply string
                    lock gate {
                        tree.Refresh()
                        if command == "list" {
                            reply = tree.FormatSnapshot()
                        } else if command == "term" || command == "kill" {
                            tree.Signal(if command == "kill" { 9 } else { 15 })
                            reply = "ok"
                        } else {
                            throw IOException("Unknown containment supervisor request.")
                        }
                    }
                    await writer.WriteLineAsync(reply)
                }
            } finally {
                stop.Cancel()
                await observer
            }
        }

        private async func ObserveAsync(tree UnixTree, gate object, stop CancellationToken) Task {
            using let timer = PeriodicTimer(TimeSpan.FromMilliseconds(20))
            try {
                for await timer.WaitForNextTickAsync(stop) {
                    lock gate {
                        tree.Refresh()
                    }
                }
            } catch (OperationCanceledException) when stop.IsCancellationRequested { }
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
