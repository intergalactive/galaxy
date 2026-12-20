package Galaxy.Sdk

import Microsoft.Win32.SafeHandles
import System
import System.ComponentModel
import System.IO
import System.IO.Pipes
import System.Runtime.InteropServices
import System.Threading
import System.Threading.Tasks

internal class SdkStdioChild : ISdkStdioChild {
    private let process SafeFileHandle?
    private var error Stream?
    private var disposing int32
    private var stopFailure Exception?
    private var lifetime SdkChildExit?

    internal prop Id int32 { get; }
    public prop Input Stream { get; }
    public prop Output Stream { get; }
    internal prop Error Stream -> error ?? throw InvalidOperationException("The runtime stderr stream is no longer owned by the child.")
    public func TakeError() Stream -> Interlocked.Exchange(ref error, nil) ??
        throw InvalidOperationException("The runtime stderr stream is no longer owned by the child.")
    internal prop StopFailure Exception? -> stopFailure
    public func WatchExit(signal SdkChildExitSignal? = nil) Task[SdkObservedExit] ->
        (lifetime ??= SdkChildExit(Id, process, signal)).Completion
    public func ProbeExit() SdkObservedExit? -> lifetime!!.ProbeExit()
    public func Kill(force bool) { lifetime!!.Kill(force) }

    private init(id int32, input Stream, output Stream, error Stream, process SafeFileHandle?) {
        Id = id
        Input = input
        Output = output
        this.error = error
        this.process = process
    }

    shared {
        internal func Start(launch SdkProcessLaunch, beforeWindowsDuplicate Action? = nil,
                            ignoreInput bool = false) SdkStdioChild {
            let windows = OptionCollections.WindowsEnvironment
            var input AnonymousPipeServerStream? = nil
            var output AnonymousPipeServerStream? = nil
            var error AnonymousPipeServerStream? = nil
            var process SafeFileHandle? = nil
            var pid = -1
            try {
                using let key = launch.PinKeyDescriptor()
                let stdin = AnonymousPipeServerStream(PipeDirection.Out, HandleInheritability.None)
                input = stdin
                let stdout = AnonymousPipeServerStream(PipeDirection.In, HandleInheritability.None)
                output = stdout
                let stderr = AnonymousPipeServerStream(PipeDirection.In, HandleInheritability.None)
                error = stderr
                if windows {
                    let (id, handle) = SdkWindowsStdio.Spawn(launch, stdin.ClientSafePipeHandle,
                        stdout.ClientSafePipeHandle, stderr.ClientSafePipeHandle, beforeWindowsDuplicate)
                    pid = id
                    process = handle
                } else {
                    pid = launch.SpawnUnix(ChildFd(stdout), ChildFd(stderr), ChildFd(stdin), keySource: key)
                }
                stdin.DisposeLocalCopyOfClientHandle()
                if ignoreInput { stdin.Dispose() }
                stdout.DisposeLocalCopyOfClientHandle()
                stderr.DisposeLocalCopyOfClientHandle()
                return SdkStdioChild(pid, ignoreInput ? Stream.Null : stdin, stdout, stderr, process)
            } catch (Exception) {
                try {
                    let _ = TryStop(pid, process)
                } finally {
                    process?.Dispose()
                    input?.Dispose()
                    output?.Dispose()
                    error?.Dispose()
                }
                rethrow
            }
        }

        private func ChildFd(pipe AnonymousPipeServerStream) int32 ->
            pipe.ClientSafePipeHandle.DangerousGetHandle().ToInt32()

        private func TryStop(pid int32, process SafeFileHandle?) Exception? {
            try {
                if let handle = process { SdkWindowsStdio.Stop(handle) }
                else if pid > 0 { StopUnix(pid) }
                return nil
            } catch (failure Exception) {
                return failure
            }
        }

        private func StopUnix(pid int32) {
            if WaitUnix(pid, 1) != 0 { return }
            let status = RuntimeInformation.IsOSPlatform(OSPlatform.OSX) ? MacKill(pid, 9) : LinuxKill(pid, 9)
            if status != 0 {
                let code = Marshal.GetLastWin32Error()
                if code != 3 { throw Win32Exception(code, "Could not stop the runtime process.") }
            }
            let _ = WaitUnix(pid, 0)
        }

        private func WaitUnix(pid int32, flags int32) int32 {
            let mac = RuntimeInformation.IsOSPlatform(OSPlatform.OSX)
            while true {
                var status int32
                let result = mac ? MacWait(pid, out status, flags) : LinuxWait(pid, out status, flags)
                if result >= 0 { return result }
                let code = Marshal.GetLastWin32Error()
                if code == 10 { return -1 } // ECHILD: already reaped.
                if code != 4 { throw Win32Exception(code, "Could not reap the runtime process.") }
            }
        }

        @DllImport("libc", EntryPoint: "kill", SetLastError: true)
        private func LinuxKill(pid int32, signal int32) int32;
        @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "kill", SetLastError: true)
        private func MacKill(pid int32, signal int32) int32;
        @DllImport("libc", EntryPoint: "waitpid", SetLastError: true)
        private func LinuxWait(pid int32, out status int32, flags int32) int32;
        @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "waitpid", SetLastError: true)
        private func MacWait(pid int32, out status int32, flags int32) int32;
    }

    public func Dispose() {
        if Interlocked.Exchange(ref disposing, 1) != 0 { return }
        try {
            if lifetime == nil { stopFailure = TryStop(Id, process) }
        } finally {
            Input.Dispose()
            Output.Dispose()
            Interlocked.Exchange(ref error, nil)?.Dispose()
            if lifetime == nil { process?.Dispose() }
        }
    }
}
