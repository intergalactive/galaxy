package Galaxy.Sdk

import Microsoft.Win32.SafeHandles
import System
import System.ComponentModel
import System.IO
import System.Runtime.InteropServices
import System.Threading
import System.Threading.Tasks

internal interface ISdkStdioChild : IDisposable {
    prop Input Stream { get; }
    prop Output Stream { get; }
    prop Error Stream { get; }
    func WatchExit() Task[int32];
    func Kill();
}

internal class SdkChildExit {
    private let gate object = Object()
    private let pid int32
    private let process SafeFileHandle?
    private let result TaskCompletionSource[int32] = TaskCompletionSource[int32](TaskCreationOptions.RunContinuationsAsynchronously)
    private let watcher Task

    internal prop Completion Task[int32] -> result.Task

    internal init(pid int32, process SafeFileHandle?) {
        this.pid = pid
        this.process = process
        watcher = Task.Factory.StartNew(ObserveExit, CancellationToken.None, TaskCreationOptions.LongRunning, TaskScheduler.Default)
    }

    internal func Kill() {
        lock gate {
            if result.Task.IsCompleted { return }
            if let handle = process {
                SdkWindowsStdio.RequestKill(handle)
            } else {
                let mac = RuntimeInformation.IsOSPlatform(OSPlatform.OSX)
                let status = mac ? MacKill(pid, 9) : LinuxKill(pid, 9)
                if status != 0 && Marshal.GetLastWin32Error() != 3 {
                    throw Win32Exception(Marshal.GetLastWin32Error(), "Could not stop the runtime process.")
                }
            }
        }
    }

    private func ObserveExit() {
        try {
            if let handle = process {
                let code = SdkWindowsStdio.WaitForExit(handle)
                lock gate { let _ = result.TrySetResult(code) }
            } else {
                ObserveUnixExit()
            }
        } catch (error Exception) {
            lock gate { let _ = result.TrySetException(error) }
        } finally { process?.Dispose() }
    }

    private func ObserveUnixExit() {
        let mac = RuntimeInformation.IsOSPlatform(OSPlatform.OSX)
        // Wait without reaping: the PID must stay reserved until reaping and kill
        // can be serialized. We do not interpret the platform-specific siginfo_t.
        let info = Marshal.AllocHGlobal(256)
        try {
            for {
                let observed = mac ? MacWaitId(1, pid, info, 0x24) : LinuxWaitId(1, pid, info, 0x1000004)
                if observed == 0 { break }
                let error = Marshal.GetLastWin32Error()
                if error != 4 { throw Win32Exception(error, "Could not observe the runtime process.") }
            }
        } finally { Marshal.FreeHGlobal(info) }
        lock gate {
            for {
                var status int32
                let reaped = mac ? MacWait(pid, out status, 0) : LinuxWait(pid, out status, 0)
                if reaped == pid {
                    let signal = status & 0x7f
                    let _ = result.TrySetResult(signal == 0 ? (status >> 8) & 0xff : 128 + signal)
                    return
                }
                let error = Marshal.GetLastWin32Error()
                if error != 4 { throw Win32Exception(error, "Could not reap the runtime process.") }
            }
        }
    }

    shared {
        @DllImport("libc", EntryPoint: "waitid", SetLastError: true)
        private func LinuxWaitId(kind int32, pid int32, info nint, options int32) int32;
        @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "waitid", SetLastError: true)
        private func MacWaitId(kind int32, pid int32, info nint, options int32) int32;
        @DllImport("libc", EntryPoint: "waitpid", SetLastError: true)
        private func LinuxWait(pid int32, out status int32, options int32) int32;
        @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "waitpid", SetLastError: true)
        private func MacWait(pid int32, out status int32, options int32) int32;
        @DllImport("libc", EntryPoint: "kill", SetLastError: true)
        private func LinuxKill(pid int32, signal int32) int32;
        @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "kill", SetLastError: true)
        private func MacKill(pid int32, signal int32) int32;
    }
}
