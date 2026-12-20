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
    func TakeError() Stream;
    func WatchExit(signal SdkChildExitSignal? = nil) Task[SdkObservedExit];
    func ProbeExit() SdkObservedExit?;
    func Kill(force bool);
}

internal data class SdkObservedExit(Code int32?, Cause Exception? = nil)

internal class SdkChildExit {
    private let gate object = Object()
    private let pid int32
    private let process SafeFileHandle?
    private let signal SdkChildExitSignal?
    private let result TaskCompletionSource[SdkObservedExit] = TaskCompletionSource[SdkObservedExit](TaskCreationOptions.RunContinuationsAsynchronously)
    private let watcher Task
    private var exit SdkObservedExit?
    private var watchFinished bool

    internal prop Completion Task[SdkObservedExit] -> result.Task

    internal init(pid int32, process SafeFileHandle?, signal SdkChildExitSignal?) {
        this.pid = pid
        this.process = process
        this.signal = signal
        watcher = Task.Factory.StartNew(ObserveExit, CancellationToken.None, TaskCreationOptions.LongRunning, TaskScheduler.Default)
    }

    internal func Kill(force bool) {
        lock gate {
            if ProbeExitLocked() != nil { return }
            if let handle = process {
                SdkWindowsStdio.RequestKill(handle)
            } else {
                let mac = RuntimeInformation.IsOSPlatform(OSPlatform.OSX)
                let signal = force ? 9 : 15
                let status = mac ? MacKill(pid, signal) : LinuxKill(pid, signal)
                if status != 0 && Marshal.GetLastWin32Error() != 3 {
                    throw Win32Exception(Marshal.GetLastWin32Error(), "Could not stop the runtime process.")
                }
            }
        }
    }

    internal func ProbeExit() SdkObservedExit? {
        lock gate { return ProbeExitLocked() }
    }

    private func ProbeExitLocked() SdkObservedExit? {
        if exit != nil { return exit }
        let observed SdkObservedExit? = if let handle = process {
            SdkWindowsStdio.HasExited(handle) ? SdkWindowsStdio.ReadExit(handle) : nil
        } else {
            let code = ReapUnixLocked()
            code == nil ? nil : SdkObservedExit(code)
        }
        if observed != nil { PublishExitLocked(observed) }
        return exit
    }

    private func PublishExitLocked(observed SdkObservedExit) {
        if exit != nil { return }
        signal?.Record()
        exit = observed
        let _ = result.TrySetResult(observed)
        if watchFinished { process?.Dispose() }
    }

    private func ObserveExit() {
        try {
            if let handle = process {
                SdkWindowsStdio.WaitForExit(handle)
                lock gate { if exit == nil { PublishExitLocked(SdkWindowsStdio.ReadExit(handle)) } }
            } else {
                ObserveUnixExit()
            }
        } catch (error Exception) {
            lock gate {
                signal?.Record()
                let _ = result.TrySetException(error)
            }
        } finally {
            lock gate {
                watchFinished = true
                if exit != nil { process?.Dispose() }
            }
        }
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
            if exit != nil { return }
            try { PublishExitLocked(SdkObservedExit(ReapUnixLocked())) }
            catch (error Win32Exception) { PublishExitLocked(SdkObservedExit(nil, error)) }
        }
    }

    private func ReapUnixLocked() int32? {
        let mac = RuntimeInformation.IsOSPlatform(OSPlatform.OSX)
        for {
            var status int32
            let reaped = mac ? MacWait(pid, out status, 1) : LinuxWait(pid, out status, 1)
            if reaped == 0 { return nil }
            if reaped == pid {
                let signal = status & 0x7f
                return signal == 0 ? (status >> 8) & 0xff : 128 + signal
            }
            let error = Marshal.GetLastWin32Error()
            if error != 4 { throw Win32Exception(error, "Could not reap the runtime process.") }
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
