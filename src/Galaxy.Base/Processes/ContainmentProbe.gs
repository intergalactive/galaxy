package Galaxy.Base.Processes

import Microsoft.Win32.SafeHandles
import System
import System.Collections.Generic
import System.Diagnostics
import System.IO
import System.IO.Pipes
import System.Runtime.InteropServices
import System.Text
import System.Threading

internal enum UnixProbeRootState {
    Unconfirmed,
    Running,
    Exited,
    Lost
}

internal shared class ContainmentProbe {
    internal func Run(launch ContainmentLaunch, image ExecutableImage) string? {
        let timer = Stopwatch.StartNew()
        let timeout = TimeSpan.FromSeconds(10)
        let inheritance = if OperatingSystem.IsWindows() { HandleInheritability.Inheritable } else { HandleInheritability.None }
        using let input = AnonymousPipeServerStream(PipeDirection.Out, inheritance)
        using let output = AnonymousPipeServerStream(PipeDirection.In, inheritance)
        using let error = AnonymousPipeServerStream(PipeDirection.In, inheritance)
        return if OperatingSystem.IsWindows() { RunWindows(launch, image, input, output, error, timer, timeout) }
               else { RunUnix(launch, image, input, output, error, timer, timeout) }
    }

    private func RunWindows(launch ContainmentLaunch, image ExecutableImage, input AnonymousPipeServerStream,
                            output AnonymousPipeServerStream, error AnonymousPipeServerStream,
                            timer Stopwatch, timeout TimeSpan) string? {
        using let job = WindowsContainment.CreateOwnedJob()
        using let process = WindowsContainment.StartProbe(launch, image, job,
            input.ClientSafePipeHandle, output.ClientSafePipeHandle, error.ClientSafePipeHandle)
        CloseChildEnds(input, output, error)
        try {
            let remaining = Math.Max(0.0, (timeout - timer.Elapsed).TotalMilliseconds)
            if WindowsNative.WaitForSingleObject(process, uint32(remaining)) != 0 ||
                WindowsContainment.TryExitCode(process) != 0 { return nil }
            return ReadReply(output)
        } finally {
            // The job owns descendants independently of the probe root.
            let _ = WindowsNative.TerminateJob(job, 1)
        }
    }

    private func RunUnix(launch ContainmentLaunch, image ExecutableImage, input AnonymousPipeServerStream,
                         output AnonymousPipeServerStream, error AnonymousPipeServerStream,
                         timer Stopwatch, timeout TimeSpan) string? {
        let argv = List[string]{launch.FileName}
        argv.AddRange(launch.Arguments)
        let environment = List[string]()
        for entry in launch.EnvironmentForSpawn() {
            if let value = entry.Value { environment.Add("${entry.Key}=$value") }
        }
        let info = Marshal.AllocHGlobal(256)
        try {
            let pid = UnixTree.SpawnGroup(argv, environment, launch.WorkingDirectory,
                int32(input.ClientSafePipeHandle.DangerousGetHandle()), int32(output.ClientSafePipeHandle.DangerousGetHandle()),
                int32(error.ClientSafePipeHandle.DangerousGetHandle()), image)
            var root = UnixProbeRootState.Unconfirmed
            var status = -1
            try {
                CloseChildEnds(input, output, error)
                root = WaitForUnixRoot(pid, info, timer, timeout)
            } finally {
                status = CleanupUnixRoot(root, () -> ObserveUnixRoot(pid, info), () -> {
                    // WNOWAIT does not reserve the root: the host can reap it and the
                    // group ID can be reused before this signal. Closing the window
                    // requires exclusive tree ownership (subreaper or pidfd-based; #403).
                    let _ = UnixSpawnNative.Kill(-pid, 9)
                }, () -> ReapUnixRoot(pid))
            }
            return if root == UnixProbeRootState.Exited && status == 0 { ReadReply(output) } else { nil }
        } finally {
            Marshal.FreeHGlobal(info)
        }
    }

    private func CloseChildEnds(input AnonymousPipeServerStream, output AnonymousPipeServerStream,
                                error AnonymousPipeServerStream) {
        input.DisposeLocalCopyOfClientHandle()
        input.Dispose()
        output.DisposeLocalCopyOfClientHandle()
        error.DisposeLocalCopyOfClientHandle()
    }

    private func WaitForUnixRoot(pid int32, info nint, timer Stopwatch, timeout TimeSpan) UnixProbeRootState {
        while timer.Elapsed < timeout {
            let root = ObserveUnixRoot(pid, info)
            if root is UnixProbeRootState.Exited or UnixProbeRootState.Lost { return root }
            Thread.Sleep(10)
        }
        return UnixProbeRootState.Unconfirmed
    }

    private func ObserveUnixRoot(pid int32, info nint) UnixProbeRootState {
        Marshal.WriteInt32(info, 0, 0)
        // P_PID; WEXITED | WNOHANG | WNOWAIT (the flags differ by OS).
        let result = if OperatingSystem.IsMacOS() { UnixSpawnNative.MacWaitId(1, uint32(pid), info, 0x25) }
                     else { UnixSpawnNative.LinuxWaitId(1, uint32(pid), info, 0x1000005) }
        if result == 0 {
            return if Marshal.ReadInt32(info, 0) == 0 { UnixProbeRootState.Running } else { UnixProbeRootState.Exited }
        }
        return UnixWaitFailure(Marshal.GetLastPInvokeError())
    }

    internal func UnixWaitFailure(error int32) UnixProbeRootState ->
        // Only EINTR can be retried. ECHILD means the host may already have reaped the root.
        if error == 4 { UnixProbeRootState.Unconfirmed } else { UnixProbeRootState.Lost }

    internal func CleanupUnixRoot(root UnixProbeRootState, confirm Func[UnixProbeRootState],
                                  signal Action, reap Func[int32]) int32 {
        if root == UnixProbeRootState.Lost { return -1 }
        // Reconfirm without reaping: an exited root is still ours only while
        // it remains waitable. Do not use the numeric group after ownership loss.
        let current = confirm()
        if current != UnixProbeRootState.Exited &&
            (current != UnixProbeRootState.Running || root == UnixProbeRootState.Exited) { return -1 }
        signal()
        return reap()
    }

    private func ReapUnixRoot(pid int32) int32 {
        let timer = Stopwatch.StartNew()
        do {
            let result = UnixSpawnNative.WaitPid(pid, out let status, 1)
            if result == pid { return status }
            if result < 0 && Marshal.GetLastPInvokeError() != 4 { return -1 }
            Thread.Sleep(5)
        } while timer.ElapsedMilliseconds < 100
        // A kernel-blocked process can take longer to receive SIGKILL. Do not
        // make startup wait for that final reap.
        let _ = ThreadPool.UnsafeQueueUserWorkItem[int32](pending -> {
            while UnixSpawnNative.WaitPid(pending, out _, 0) < 0 && Marshal.GetLastPInvokeError() == 4 { }
        }, pid, false)
        return -1
    }

    private func ReadReply(output AnonymousPipeServerStream) string? {
        // Read only already-written bytes; even a descendant that escaped the
        // group and kept stdout open cannot hold up the caller waiting for EOF.
        let handle = output.SafePipeHandle
        var count int32
        if OperatingSystem.IsWindows() {
            if PeekPipe(handle, 0, 0, 0, out count, 0) == 0 { return nil }
        } else {
            let result = if OperatingSystem.IsMacOS() { MacAvailable(handle, 0x4004667F, out count) }
                         else { LinuxAvailable(handle, 0x541B, out count) }
            if result != 0 { return nil }
        }
        if count <= 0 || count >= 256 { return nil }
        let bytes = [256]uint8
        output.ReadExactly(bytes, 0, count)
        return Encoding.UTF8.GetString(bytes, 0, count)
    }

    @DllImport("libc", EntryPoint: "ioctl", SetLastError: true)
    private func LinuxAvailable(pipe SafePipeHandle, request nuint, out count int32) int32;

    @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "ioctl", SetLastError: true)
    private func MacAvailable(pipe SafePipeHandle, request nuint, out count int32) int32;

    @DllImport("kernel32.dll", EntryPoint: "PeekNamedPipe", SetLastError: true)
    private func PeekPipe(pipe SafePipeHandle, buffer nint, length uint32, read nint, out available int32, left nint) int32;
}
