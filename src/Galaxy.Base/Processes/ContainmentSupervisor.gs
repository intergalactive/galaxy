package Galaxy.Base.Processes

import Microsoft.Win32.SafeHandles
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

internal class ContainmentSupervisor : ContainmentBackend {
    private let waitForSupervisor Func[Task[int32]]
    private let pipe Stream
    private let input Stream
    private let output Stream
    private let error Stream
    private let reader StreamReader
    private let writer StreamWriter
    private let pid int32
    private let windows bool
    private var inFlight Task[string]?
    private var released bool
    private var rootExitCode int32?
    private var confirmedShutdown Task?

    internal init(waitForSupervisor Func[Task[int32]], pipe Stream, input Stream, output Stream,
                  error Stream, reader StreamReader, writer StreamWriter, pid int32, windows bool) {
        this.waitForSupervisor = waitForSupervisor
        this.pipe = pipe
        this.input = input
        this.output = output
        this.error = error
        this.reader = reader
        this.writer = writer
        this.pid = pid
        this.windows = windows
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

    private func RequestAsync(command string, token CancellationToken) Task[string?] {
        if token.CanBeCanceled {
            return RequestCoreAsync(command, token)
        }
        let deadline = CancellationTokenSource(TimeSpan.FromSeconds(5))
        return FinishRequestAsync(RequestCoreAsync(command, deadline.Token), deadline)
    }

    private func RequestCoreAsync(command string, token CancellationToken) Task[string?] {
        if let shutdown = confirmedShutdown {
            return CompletedReplyAsync(shutdown, token)
        }
        return CollectReplyAsync(CaptureReplyAsync(QueueRequestAsync(command, token)), token)
    }

    private async func QueueRequestAsync(command string, token CancellationToken) Task[string] {
        // A caller's deadline bounds its wait, not the wire exchange. A later
        // retry must consume the earlier reply before writing another command.
        if let prior = inFlight {
            let _ = await prior.WaitAsync(token)
        }
        token.ThrowIfCancellationRequested()
        let current = ExchangeAsync(command)
        inFlight = current
        let reply = await current.WaitAsync(token)
        inFlight = nil
        return reply
    }

    private async func ExchangeAsync(command string) Task[string] {
        await writer.WriteLineAsync(command.AsMemory(), CancellationToken.None)
        return await ReadLineAsync(reader, CancellationToken.None)
    }

    private async func FinishRequestAsync(request Task[string?], timeout CancellationTokenSource) Task[string?] {
        using let deadline = timeout
        return await request
    }

    private async func CaptureReplyAsync(request Task[string]) Task[string?] {
        try {
            return await request
        } catch (ex Exception) when ex is IOException || ex is ObjectDisposedException {
            // EOF tells the isolated supervisor to hard-kill and reap its tree.
            pipe.Dispose()
            if !windows || rootExitCode == nil {
                rethrow
            }
        }
        return nil
    }

    private async func CollectReplyAsync(request Task[string?], token CancellationToken) Task[string?] {
        let reply = await request
        if let response = reply {
            // A valid error reply does not break transport ownership; a retry
            // can still confirm cleanup if the underlying observation recovers.
            return ValidateReply(response)
        }
        return await CompletedReplyAsync(ConfirmShutdownAsync(), token)
    }

    private func ConfirmShutdownAsync() Task {
        if let shutdown = confirmedShutdown {
            return shutdown
        }
        let confirmation = ConfirmReleaseAsync(waitForSupervisor(), inFlight)
        confirmedShutdown = confirmation
        return confirmation
    }

    private async func CompletedReplyAsync(shutdown Task, token CancellationToken) Task[string?] {
        await shutdown.WaitAsync(token)
        return nil
    }

    public async func SnapshotAsync(token CancellationToken = default(CancellationToken)) Task[ContainmentSnapshot] {
        let reply = await RequestAsync("list", token)
        if reply == nil {
            return ContainmentSnapshot(rootExitCode, Array.Empty[int32](), false)
        }
        let fields = reply.Split(' ')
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
        if exitCode != nil {
            rootExitCode = exitCode
        }
        return ContainmentSnapshot(exitCode, members, fields[fields.Length - 1] == "+", suspected)
    }

    public async func SignalAsync(hard bool, token CancellationToken = default(CancellationToken)) Task {
        if !hard && windows {
            // Windows provides no cooperative, job-scoped process-tree signal.
            input.Dispose()
            return
        }
        let _ = await RequestAsync(if hard { "kill" } else { "term" }, token)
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
        return ConfirmShutdownAsync()
    }

    shared {
        internal const PreLaunchFailure int32 = 20

        internal func StartAsync(driver ContainmentLaunch, hostStart ContainmentLaunch,
                                 token CancellationToken, unixPipeDirectory string?) Task[ContainmentBackend] {
            let name = "gx-pc-${Convert.ToHexString(RandomNumberGenerator.GetBytes(12))}"
            let pipes = SupervisorChannels.Create(name, unixPipeDirectory)
            let deadline = CancellationTokenSource.CreateLinkedTokenSource(token)
            // A cold supervisor startup and all four pipe connections share this
            // budget. The caller can still enforce an earlier deadline.
            deadline.CancelAfter(TimeSpan.FromSeconds(30))
            var host SupervisorHost
            try {
                host = SupervisorHost.Start(PrepareHost(hostStart, pipes.SocketPath.Name))
            } catch (ex Win32Exception) {
                pipes.Dispose()
                deadline.Dispose()
                throw IOException("Could not start the containment supervisor '${hostStart.FileName}': ${ex.Message}", ex)
            } catch (Exception) {
                pipes.Dispose()
                deadline.Dispose()
                rethrow
            }
            return FinishStartAsync(HandshakeAsync(driver, host, pipes, deadline.Token), host, pipes, deadline)
        }

        internal func PrepareHost(source ContainmentLaunch, pipeName string) ContainmentLaunch {
            let args = List[string](source.Arguments)
            args.Add(ProcessContainment.SupervisorArgument)
            args.Add(pipeName)
            return source.WithArguments(args)
        }

        private async func HandshakeAsync(driver ContainmentLaunch, host SupervisorHost, pipes SupervisorChannels,
                                          token CancellationToken) Task[ContainmentBackend] {
            await ConnectControlAsync(pipes.Control, host, token)
            let reader = StreamReader(pipes.Control, Encoding.UTF8, false, 4096, true)
            let writer = StreamWriter(pipes.Control, UTF8Encoding(false), 4096, true)
            writer.AutoFlush = true
            await writer.WriteLineAsync(Encode(driver).AsMemory(), token)
            if await ReadReplyAsync(reader, token) != "ready" {
                throw IOException("The containment supervisor did not open its driver pipes.")
            }
            await pipes.Input.WaitForConnectionAsync(token)
            await pipes.Output.WaitForConnectionAsync(token)
            await pipes.Error.WaitForConnectionAsync(token)
            pipes.SocketPath.UnlinkConnected([]string{"", "-i", "-o", "-e"})
            let windows = OperatingSystem.IsWindows()
            let input Stream = if windows && driver.Shell {
                // The driver inherits a connected read end with no writer, so its first read sees EOF.
                pipes.Input.Dispose()
                Stream.Null
            } else { pipes.Input }
            token.ThrowIfCancellationRequested()
            // A cancelled write can still deliver the complete command.
            pipes.StartMayHaveBeenSent = true
            await writer.WriteLineAsync("start".AsMemory(), token)
            let pid = Int32.Parse(await ReadReplyAsync(reader, token), CultureInfo.InvariantCulture)
            return ContainmentSupervisor(() -> WaitForSupervisorAsync(host), pipes.Control, input, pipes.Output,
                                         pipes.Error, reader, writer, pid, windows)
        }

        private func ConnectControlAsync(control NamedPipeServerStream, host SupervisorHost, token CancellationToken) Task {
            let race = CancellationTokenSource.CreateLinkedTokenSource(token)
            let connect = CancelExitWatchOnConnectAsync(control.WaitForConnectionAsync(race.Token), race)
            let watch = CancelConnectionOnExitAsync(host.WaitForExitCodeAsync(race.Token), race)
            // Both operations must settle before startup cleanup can close the pipe or the host handle.
            return DisposeConnectionRaceAsync(Task.WhenAll(watch, connect), race)
        }

        private async func CancelExitWatchOnConnectAsync(connect Task, race CancellationTokenSource) Task {
            try {
                await connect
            } finally {
                race.Cancel()
            }
        }

        private async func CancelConnectionOnExitAsync(exit Task[int32], race CancellationTokenSource) Task {
            try {
                let code = await exit
                if !race.IsCancellationRequested {
                    throw IOException("The containment supervisor exited before opening its control pipe (exit code $code).")
                }
            } catch (OperationCanceledException) when race.IsCancellationRequested {
            } finally {
                race.Cancel()
            }
        }

        private async func DisposeConnectionRaceAsync(completion Task, race CancellationTokenSource) Task {
            using let lifetime = race
            await completion
        }

        private async func FinishStartAsync(start Task[ContainmentBackend], host SupervisorHost, pipes SupervisorChannels,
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
            // A launch may outlive the first deadline. Retain the handle, not an unbounded wait.
            if pipes.StartMayHaveBeenSent {
                return await RecoverStartAsync(failure, ObserveStartupExitAsync(host), true, host)
            }
            return await RecoverStartAsync(failure, WaitForSupervisorAsync(host), false)
        }

        private func ObserveStartupExitAsync(host SupervisorHost) Task[int32] {
            let timeout = CancellationTokenSource(TimeSpan.FromSeconds(6))
            return FinishSupervisorExitAsync(host.WaitForExitCodeAsync(timeout.Token), nil, timeout)
        }

        internal async func RecoverStartAsync(failure Exception, exit Task[int32], launchPossible bool,
                                              host SupervisorHost? = nil) Task[ContainmentBackend] {
            var code int32
            var retained = false
            try {
                code = await exit
            } catch (ex Exception) {
                if launchPossible {
                    let retry Func[Task[int32]]? = if let pending = host { () -> WaitForSupervisorAsync(pending) } else { nil }
                    retained = retry != nil
                    throw ContainmentCleanupUnconfirmedException(failure, ex, retry)
                }
                throw AggregateException("Containment startup failed and the supervisor exit could not be observed.", failure, ex)
            } finally {
                if !retained { host?.Dispose() }
            }
            if launchPossible && code != 0 && code != PreLaunchFailure {
                throw ContainmentCleanupUnconfirmedException(failure, CleanupFailure(code))
            }
            ExceptionDispatchInfo.Throw(failure)
            throw UnreachableException()
        }

        private func WaitForSupervisorAsync(host SupervisorHost) Task[int32] {
            let timeout = CancellationTokenSource(TimeSpan.FromSeconds(6))
            return FinishSupervisorExitAsync(host.WaitForExitCodeAsync(timeout.Token), host, timeout)
        }

        private async func FinishSupervisorExitAsync(exit Task[int32], host SupervisorHost?,
                                                     timeout CancellationTokenSource) Task[int32] {
            using let process = host
            using let deadline = timeout
            return await exit
        }

        private async func ConfirmReleaseAsync(exit Task[int32], request Task[string]?) Task {
            if request != nil {
                await ObserveClosedRequestAsync(request)
            }
            let code = await exit
            if code != 0 {
                throw CleanupFailure(code)
            }
        }

        private async func ObserveClosedRequestAsync(request Task[string]) Task {
            try {
                let _ = await request
            } catch (IOException) { }
              catch (ObjectDisposedException) { }
              catch (OperationCanceledException) { }
        }

        private func CleanupFailure(code int32) IOException ->
            IOException("The containment supervisor could not confirm cleanup (exit code $code).")

        internal func Client(name string, direction PipeDirection) NamedPipeClientStream {
            // The dedicated supervisor uses blocking I/O. On Windows, synchronous
            // operations on an overlapped pipe wait for ThreadPool completions.
            return NamedPipeClientStream(".", name, direction, PipeOptions.CurrentUserOnly)
        }

        private async func ReadReplyAsync(reader StreamReader, token CancellationToken) Task[string] {
            return ValidateReply(await ReadLineAsync(reader, token))
        }

        private async func ReadLineAsync(reader StreamReader, token CancellationToken) Task[string] {
            let reply = await reader.ReadLineAsync(token)
            if reply == nil {
                throw EndOfStreamException("The containment supervisor disconnected.")
            }
            return reply
        }

        private func ValidateReply(reply string) string {
            if reply.StartsWith("error:", StringComparison.Ordinal) {
                throw IOException(reply.Substring(6))
            }
            return reply
        }

        internal func Encode(driver ContainmentLaunch) string {
            let fields = List[string]{driver.FileName, driver.WorkingDirectory,
                                     driver.Arguments.Count.ToString(CultureInfo.InvariantCulture)}
            fields.AddRange(driver.Arguments)
            for entry in driver.EnvironmentForSpawn() {
                if let value = entry.Value {
                    fields.Add(entry.Key)
                    fields.Add(value)
                }
            }
            if driver.Shell { fields.Add("shell") }
            let encoded = List[string]()
            for field in fields {
                encoded.Add(Convert.ToBase64String(Encoding.UTF8.GetBytes(field)))
            }
            return String.Join('\t', encoded)
        }

        internal func SuperviseUnixAsync(pipeName string) Task[int32] {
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
                if !AcceptStart(reader, writer) {
                    return (nil, 0)
                }
                tree = StartTree(request, input, output, error)
            } catch (ex Exception) {
                try {
                    writer.WriteLine("error:${ex.Message.Replace('\n', ' ').Replace('\r', ' ')}")
                } catch (IOException) { }
                return (nil, PreLaunchFailure)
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
                // The command error travels over the pipe; the process exit now
                // reports whether the owned tree's cleanup completed.
                return (tree, 0)
            }
        }

        internal func AcceptStart(reader StreamReader, writer StreamWriter) bool {
            // Confirm all endpoints before a fast driver can exit and close them.
            writer.WriteLine("ready")
            return reader.ReadLine() == "start"
        }

        private func StartTree(request string, input NamedPipeClientStream, output NamedPipeClientStream,
                               error NamedPipeClientStream) UnixTree {
            let launch = Decode(request)
            let argv = List[string]{launch.FileName}
            argv.AddRange(launch.Arguments)
            let env = List[string]()
            for entry in launch.EnvironmentForSpawn() {
                env.Add("${entry.Key}=${entry.Value}")
            }
            using let nullInput = if launch.Shell { File.OpenHandle("/dev/null") } else { nil }
            if launch.Shell && OperatingSystem.IsLinux() {
                // This one-launch supervisor passes an already-raised score to the child.
                let path = "/proc/self/oom_score_adj"
                let current = Int32.Parse(File.ReadAllText(path), CultureInfo.InvariantCulture)
                File.WriteAllText(path, Math.Min(1000, Math.Max(500, current + 1)).ToString(CultureInfo.InvariantCulture))
            }
            let stdin = nullInput?.DangerousGetHandle() ?? input.SafePipeHandle.DangerousGetHandle()
            return UnixTree.Start(argv, env, launch.WorkingDirectory, int32(stdin),
                                  int32(output.SafePipeHandle.DangerousGetHandle()), int32(error.SafePipeHandle.DangerousGetHandle()))
        }

        internal func Decode(request string) ContainmentLaunch {
            let fields = request.Split('\t')
            for i in 0 ... fields.Length {
                fields[i] = Encoding.UTF8.GetString(Convert.FromBase64String(fields[i]))
            }
            let count = Int32.Parse(fields[2], CultureInfo.InvariantCulture)
            let args = List[string]()
            let env = List[KeyValuePair[string, string?]]()
            let end = 3 + count
            for i in 3 ... end {
                args.Add(fields[i])
            }
            var i = end
            for i + 1 < fields.Length {
                env.Add(KeyValuePair[string, string?](fields[i], fields[i + 1]))
                i += 2
            }
            if i < fields.Length && fields[i] != "shell" { throw InvalidDataException() }
            return ContainmentLaunch(fields[0], args, fields[1], env, i < fields.Length)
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
                writer.WriteLine(HandleCommand(() -> observation.Handle(command)))
            }
        }

        internal func HandleCommand(handle Func[string]) string {
            try {
                return handle()
            } catch (ex IOException) {
                return "error:${ex.Message.Replace('\n', ' ').Replace('\r', ' ')}"
            } catch (ex Win32Exception) {
                return "error:${ex.Message.Replace('\n', ' ').Replace('\r', ' ')}"
            } catch (ex UnauthorizedAccessException) {
                return "error:${ex.Message.Replace('\n', ' ').Replace('\r', ' ')}"
            }
        }
    }
}

internal sealed class ContainmentCleanupUnconfirmedException : AggregateException {
    private let retry Func[Task[int32]]?

    internal init(startup Exception, cleanup Exception, retry Func[Task[int32]]? = nil)
        : base("Containment startup failed and cleanup could not be confirmed.", startup, cleanup) {
        this.retry = retry
    }

    internal async func ConfirmAsync() Task {
        if let confirm = retry {
            try {
                let code = await confirm.Invoke()
                if code == 0 || code == ContainmentSupervisor.PreLaunchFailure { return }
            } catch (Exception) { }
        }
        throw this
    }
}

internal class SupervisorHost : IDisposable {
    private let unix Process?
    private let windows SafeFileHandle?

    private init(unix Process?, windows SafeFileHandle?) {
        this.unix = unix
        this.windows = windows
    }

    internal func WaitForExitCodeAsync(token CancellationToken) Task[int32] {
        return if let process = windows { WaitForWindowsExitAsync(process, token) }
               else { WaitForUnixExitAsync(unix ?? throw InvalidOperationException("Missing supervisor process."), token) }
    }

    public func Dispose() {
        unix?.Dispose()
        windows?.Dispose()
    }

    shared {
        internal func Start(launch ContainmentLaunch, initializeStdio bool = false) SupervisorHost {
            using let image = launch.OpenVerifiedImage()
            if OperatingSystem.IsWindows() {
                return SupervisorHost(nil, WindowsContainment.StartHost(launch, image))
            }
            let start = ProcessStartInfo(image?.SpawnPath ?? launch.FileName)
            start.WorkingDirectory = launch.WorkingDirectory
            // A native embedder may have closed standard descriptors. In
            // particular, CoreCLR cannot start its owner with stdin closed.
            if initializeStdio {
                start.RedirectStandardInput = true
                start.RedirectStandardOutput = true
                start.RedirectStandardError = true
            }
            let environment = start.Environment
            environment.Clear()
            for entry in launch.EnvironmentForSpawn() {
                environment[entry.Key] = entry.Value
            }
            for arg in launch.Arguments {
                start.ArgumentList.Add(arg)
            }
            image?.VerifyUnchanged()
            return SupervisorHost(Process.Start(start) ?? throw InvalidOperationException("Failed to start containment supervisor."), nil)
        }

        private async func WaitForUnixExitAsync(process Process, token CancellationToken) Task[int32] {
            await process.WaitForExitAsync(token)
            return process.ExitCode
        }

        private async func WaitForWindowsExitAsync(process SafeFileHandle, token CancellationToken) Task[int32] {
            for {
                token.ThrowIfCancellationRequested()
                if let code = WindowsContainment.TryExitCode(process) {
                    return code
                }
                await Task.Delay(20, token)
            }
        }
    }
}

internal class UnixObservation : IDisposable {
    private let gate object = Object()
    private let tree UnixTree
    private let timer Timer
    private var stopped bool

    internal init(tree UnixTree) {
        this.tree = tree
        timer = Timer(_ -> Observe(), nil, 20, 20)
    }

    internal func Handle(command string) string {
        lock gate {
            if command == "list" {
                tree.Refresh()
                return tree.FormatSnapshot()
            }
            if command == "term" || command == "kill" {
                try {
                    tree.Refresh(scanProc: true)
                } catch (IOException) { }
                  catch (Win32Exception) { }
                  catch (UnauthorizedAccessException) { }
                tree.Signal(if command == "kill" { 9 } else { 15 })
                return "ok"
            }
            throw IOException("Unknown containment supervisor request.")
        }
    }

    private func Observe() {
        lock gate {
            if stopped {
                return
            }
            try {
                tree.ObserveIdle()
            } catch (IOException) { }
              catch (Win32Exception) { }
              catch (UnauthorizedAccessException) { }
        }
    }

    public func Dispose() {
        lock gate {
            stopped = true
        }
        timer.Dispose()
    }
}

internal class SupervisorChannels : IDisposable {
    internal let SocketPath ContainmentSocketPath
    internal let Control NamedPipeServerStream
    internal let Input NamedPipeServerStream
    internal let Output NamedPipeServerStream
    internal let Error NamedPipeServerStream
    internal var StartMayHaveBeenSent bool

    private init(control NamedPipeServerStream, input NamedPipeServerStream,
                 output NamedPipeServerStream, error NamedPipeServerStream, socketPath ContainmentSocketPath) {
        Control = control
        Input = input
        Output = output
        Error = error
        SocketPath = socketPath
    }

    public func Dispose() {
        Control.Dispose()
        Input.Dispose()
        Output.Dispose()
        Error.Dispose()
        SocketPath.Dispose()
    }

    shared {
        internal func Create(name string, unixDirectory string?) SupervisorChannels {
            let path = ContainmentSocketPath(name, unixDirectory, suffixBytes: 2)
            var control NamedPipeServerStream? = nil
            var input NamedPipeServerStream? = nil
            var output NamedPipeServerStream? = nil
            var error NamedPipeServerStream? = nil
            try {
                control = path.OpenServer("", PipeDirection.InOut)
                input = path.OpenServer("-i", PipeDirection.Out)
                output = path.OpenServer("-o", PipeDirection.In)
                error = path.OpenServer("-e", PipeDirection.In)
                return SupervisorChannels(control, input, output, error, path)
            } catch (Exception) {
                control?.Dispose()
                input?.Dispose()
                output?.Dispose()
                error?.Dispose()
                path.Dispose()
                rethrow
            }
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
    internal func GetProcessGroup(pid int32) int32 -> if OperatingSystem.IsMacOS() { MacGetPgid(pid) } else { LinuxGetPgid(pid) }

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
    @DllImport("libc", EntryPoint: "waitid", SetLastError: true)
    internal func LinuxWaitId(type int32, pid uint32, info nint, flags int32) int32;
    @DllImport("libc", EntryPoint: "kill", SetLastError: true)
    private func LinuxKill(pid int32, signal int32) int32;
    @DllImport("libc", EntryPoint: "getpgid")
    private func LinuxGetPgid(pid int32) int32;
    @DllImport("libc", EntryPoint: "prctl", SetLastError: true)
    internal func Prctl(operation int32, value nuint, arg3 nuint, arg4 nuint, arg5 nuint) int32;
    @DllImport("libc", EntryPoint: "poll")
    internal func Poll(ref descriptor LinuxPollFd, count nuint, timeout int32) int32;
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
    @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "getpgid")
    private func MacGetPgid(pid int32) int32;
    @DllImport("/usr/lib/libproc.dylib", EntryPoint: "proc_listchildpids", SetLastError: true)
    internal func MacListChildren(pid int32, buffer nint, size int32) int32;
    @DllImport("/usr/lib/libproc.dylib", EntryPoint: "proc_listpids", SetLastError: true)
    internal func MacListPids(type uint32, typeInfo uint32, buffer nint, size int32) int32;
    @DllImport("/usr/lib/libproc.dylib", EntryPoint: "proc_pidinfo", SetLastError: true)
    internal func MacPidInfo(pid int32, flavor int32, arg uint64, buffer nint, size int32) int32;
}
