package Galaxy.Base.Processes

import Microsoft.Win32.SafeHandles
import System
import System.Collections.Generic
import System.ComponentModel
import System.Globalization
import System.IO
import System.IO.Pipes
import System.Runtime.InteropServices
import System.Text
import System.Threading
import System.Threading.Tasks

internal shared class ContainmentProbe {
    internal const OwnerArgument string = "--galaxy-containment-probe-owner"
    private const SocketPrefix string = "gx-cp-"
    private const DarwinProfile string = "(version 1) (allow default) (deny process-fork)"

    // Called only on the dedicated synchronous host-start worker.
    internal func Run(launch ContainmentLaunch, owner ContainmentLaunch, identity ExecutableIdentity) string? {
        try {
            return RequestAsync(launch, owner, identity).GetAwaiter().GetResult()
        } catch (OperationCanceledException) {
            return nil
        } catch (FormatException) {
            return nil
        }
    }

    private async func RequestAsync(launch ContainmentLaunch, owner ContainmentLaunch, identity ExecutableIdentity) Task[string?] {
        let name = SocketPrefix + Guid.NewGuid().ToString("N").Substring(0, 24)
        using let socket = ContainmentSocketPath(name, nil)
        let endpoint = socket.Name
        using let deadline = CancellationTokenSource(TimeSpan.FromSeconds(18))
        using let pipe = NamedPipeServerStream(endpoint, PipeDirection.InOut, 1, PipeTransmissionMode.Byte,
                                              PipeOptions.Asynchronous | PipeOptions.CurrentUserOnly)
        // No probe ends exist in this process, and the launcher inherits no probe handles.
        using let host = SupervisorHost.Start(OwnerLaunch(owner, endpoint), initializeStdio: true)
        let token = deadline.Token
        await pipe.WaitForConnectionAsync(token).ConfigureAwait(false)
        using let reader = StreamReader(pipe, Encoding.UTF8, false, 4096, true)
        let stamp = EncodeIdentity(identity)
        let request = Encoding.UTF8.GetBytes("$stamp\n${ContainmentSupervisor.Encode(launch)}\n")
        await pipe.WriteAsync(request.AsMemory(), token).ConfigureAwait(false)
        let reply = await reader.ReadLineAsync(token).ConfigureAwait(false)
        return if string.IsNullOrEmpty(reply) { nil } else { Encoding.UTF8.GetString(Convert.FromBase64String(reply)) }
    }

    private func OwnerLaunch(owner ContainmentLaunch, endpoint string) ContainmentLaunch {
        let arguments = List[string](owner.Arguments)
        arguments.Add(OwnerArgument)
        arguments.Add(endpoint)
        return owner.WithArguments(arguments)
    }

    internal async func RunOwnerAsync(endpoint string, windowsPipesReady Action[nint, nint, nint]? = nil) Task[int32] {
        let name = if !OperatingSystem.IsWindows() && Path.IsPathFullyQualified(endpoint) { Path.GetFileName(endpoint) } else { endpoint }
        if name.Length != 30 || !name.StartsWith(SocketPrefix, StringComparison.Ordinal) { return 1 }
        for digit in name.AsSpan(SocketPrefix.Length) {
            if !char.IsAsciiHexDigit(digit) { return 1 }
        }
        if !OperatingSystem.IsWindows() && UnixSpawnNative.SetSid() == -1 { return 1 }
        using let handshake = CancellationTokenSource(TimeSpan.FromSeconds(5))
        using let pipe = NamedPipeClientStream(".", endpoint, PipeDirection.InOut,
                                              PipeOptions.Asynchronous | PipeOptions.CurrentUserOnly)
        try {
            return await ExchangeAsync(pipe, handshake.Token, windowsPipesReady).ConfigureAwait(false)
        } catch (Exception) {
            return 1
        }
    }

    private async func ExchangeAsync(pipe NamedPipeClientStream, token CancellationToken,
                                     windowsPipesReady Action[nint, nint, nint]?) Task[int32] {
        await pipe.ConnectAsync(token).ConfigureAwait(false)
        using let reader = StreamReader(pipe, Encoding.UTF8, false, 4096, true)
        let stamp = await reader.ReadLineAsync(token).ConfigureAwait(false)
        let request = await reader.ReadLineAsync(token).ConfigureAwait(false)
        if stamp == nil || request == nil { return 1 }
        let launch = ContainmentSupervisor.Decode(request).WithArguments(
            []string{ProcessContainment.SupervisorArgument, ProcessContainment.SupervisorVersionArgument})
        using let image = ExecutableImage.OpenVerified(launch.FileName, DecodeIdentity(stamp))
        let reply = await RunChildAsync(launch, image, windowsPipesReady).ConfigureAwait(false)
        // The child has been cleaned up before the caller can see a reply.
        using let publish = CancellationTokenSource(TimeSpan.FromSeconds(1))
        let encoded = if reply == nil { "" } else { Convert.ToBase64String(Encoding.UTF8.GetBytes(reply)) }
        let response = Encoding.UTF8.GetBytes("$encoded\n")
        await pipe.WriteAsync(response.AsMemory(), publish.Token).ConfigureAwait(false)
        return if reply == nil { 1 } else { 0 }
    }

    private async func RunChildAsync(launch ContainmentLaunch, image ExecutableImage,
                                     windowsPipesReady Action[nint, nint, nint]?) Task[string?] {
        using let deadline = CancellationTokenSource(TimeSpan.FromSeconds(8))
        let inheritance = if OperatingSystem.IsWindows() { HandleInheritability.Inheritable } else { HandleInheritability.None }
        using let input = AnonymousPipeServerStream(PipeDirection.Out, inheritance)
        using let output = AnonymousPipeServerStream(PipeDirection.In, inheritance)
        using let error = AnonymousPipeServerStream(PipeDirection.In, inheritance)
        if OperatingSystem.IsWindows() && windowsPipesReady != nil {
            windowsPipesReady(input.ClientSafePipeHandle.DangerousGetHandle(), output.ClientSafePipeHandle.DangerousGetHandle(),
                              error.ClientSafePipeHandle.DangerousGetHandle())
        }
        let run = if OperatingSystem.IsWindows() { RunWindowsAsync(launch, image, input, output, error, deadline.Token) }
                  else { RunUnixAsync(launch, image, input, output, error, deadline.Token) }
        return await run.ConfigureAwait(false)
    }

    private async func RunWindowsAsync(launch ContainmentLaunch, image ExecutableImage, input AnonymousPipeServerStream,
                                       output AnonymousPipeServerStream, error AnonymousPipeServerStream, token CancellationToken) Task[string?] {
        using let job = WindowsContainment.CreateOwnedJob()
        using let process = WindowsContainment.StartProbe(launch, image, job,
            input.ClientSafePipeHandle, output.ClientSafePipeHandle, error.ClientSafePipeHandle)
        try {
            CloseChildEnds(input, output, error)
            return await ReadOnExitAsync(() -> WindowsContainment.TryExitCode(process), output, token).ConfigureAwait(false)
        } finally {
            let result = await WindowsContainment.DrainOwnedJobAsync(job).ConfigureAwait(false)
            if result != 0 {
                throw IOException("The launcher could not drain the probe job.")
            }
        }
    }

    private async func RunUnixAsync(launch ContainmentLaunch, image ExecutableImage, input AnonymousPipeServerStream,
                                    output AnonymousPipeServerStream, error AnonymousPipeServerStream, token CancellationToken) Task[string?] {
        using let tree = StartUnix(launch, image, input, output, error)
        try {
            CloseChildEnds(input, output, error)
            return await ReadOnExitAsync(() -> {
                tree.Refresh()
                return tree.ExitCode
            }, output, token).ConfigureAwait(false)
        } finally {
            await tree.CleanupAsync(waitUntilGone: true).ConfigureAwait(false)
        }
    }

    private async func ReadOnExitAsync(exitCode Func[int32?], output AnonymousPipeServerStream, token CancellationToken) Task[string?] {
        for !token.IsCancellationRequested {
            if let code = exitCode() {
                return if code == 0 { ReadReply(output) } else { nil }
            }
            await Task.Delay(10, token).ConfigureAwait(false)
        }
        return nil
    }

    private func StartUnix(launch ContainmentLaunch, image ExecutableImage, input AnonymousPipeServerStream,
                           output AnonymousPipeServerStream, error AnonymousPipeServerStream) UnixTree {
        let darwin = OperatingSystem.IsMacOS()
        // SIG_IGN can survive exec. The owner needs waitable children even if
        // the embedding process opts into automatic child reaping.
        let previous = if darwin { MacSignal(20, 0) } else { LinuxSignal(17, 0) }
        if previous == -1 { throw Win32Exception(Marshal.GetLastPInvokeError(), "Could not reset the probe owner SIGCHLD disposition.") }
        let argv = if darwin { List[string]{"/usr/bin/sandbox-exec", "-p", DarwinProfile, launch.FileName} }
                   else { List[string]{launch.FileName} }
        argv.AddRange(launch.Arguments)
        let environment = List[string]()
        for entry in launch.EnvironmentForSpawn() {
            if let value = entry.Value { environment.Add("${entry.Key}=$value") }
        }
        image.VerifyUnchanged()
        return UnixTree.Start(argv, environment, launch.WorkingDirectory,
            int32(input.ClientSafePipeHandle.DangerousGetHandle()), int32(output.ClientSafePipeHandle.DangerousGetHandle()),
            int32(error.ClientSafePipeHandle.DangerousGetHandle()), if darwin { nil } else { image }, darwin)
    }

    private func EncodeIdentity(identity ExecutableIdentity) string {
        let culture = CultureInfo.InvariantCulture
        return string.Join(' ', []string{identity.Device.ToString(culture), identity.Low.ToString(culture),
            identity.High.ToString(culture), identity.Change.ToString(culture), identity.ChangeNanoseconds.ToString(culture)})
    }

    private func DecodeIdentity(stamp string) ExecutableIdentity {
        let fields = stamp.Split(' ')
        if fields.Length != 5 { throw FormatException("Invalid containment probe image identity.") }
        let culture = CultureInfo.InvariantCulture
        return ExecutableIdentity(uint64.Parse(fields[0], culture), uint64.Parse(fields[1], culture),
            uint64.Parse(fields[2], culture), int64.Parse(fields[3], culture), int64.Parse(fields[4], culture))
    }

    private func CloseChildEnds(input AnonymousPipeServerStream, output AnonymousPipeServerStream,
                                error AnonymousPipeServerStream) {
        input.DisposeLocalCopyOfClientHandle()
        input.Dispose()
        output.DisposeLocalCopyOfClientHandle()
        error.DisposeLocalCopyOfClientHandle()
    }

    private func ReadReply(output AnonymousPipeServerStream) string? {
        // Read only already-written bytes; a descendant cannot hold up an EOF wait.
        let handle = output.SafePipeHandle
        var count int32
        if OperatingSystem.IsWindows() {
            if PeekPipe(handle, 0, 0, 0, out count, 0) == 0 { return nil }
        } else if UnixBytesAvailable(handle, out count) != 0 {
            return nil
        }
        if count <= 0 || count >= 256 { return nil }
        let bytes = [256]uint8
        output.ReadExactly(bytes, 0, count)
        return Encoding.UTF8.GetString(bytes, 0, count)
    }

    @DllImport("System.Native", EntryPoint: "SystemNative_GetBytesAvailable")
    private func UnixBytesAvailable(pipe SafePipeHandle, out count int32) int32;

    @DllImport("libc", EntryPoint: "signal", SetLastError: true)
    private func LinuxSignal(number int32, disposition nint) nint;

    @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "signal", SetLastError: true)
    private func MacSignal(number int32, disposition nint) nint;

    @DllImport("kernel32.dll", EntryPoint: "PeekNamedPipe", SetLastError: true)
    private func PeekPipe(pipe SafePipeHandle, buffer nint, length uint32, read nint, out available int32, left nint) int32;
}
