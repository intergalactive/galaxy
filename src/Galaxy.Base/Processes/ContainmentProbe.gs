package Galaxy.Base.Processes

import Microsoft.Win32.SafeHandles
import System
import System.Collections.Generic
import System.ComponentModel
import System.Diagnostics
import System.IO
import System.IO.Pipes
import System.Runtime.InteropServices
import System.Text
import System.Threading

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
        let pid = UnixTree.SpawnGroup(argv, environment, launch.WorkingDirectory,
            int32(input.ClientSafePipeHandle.DangerousGetHandle()), int32(output.ClientSafePipeHandle.DangerousGetHandle()),
            int32(error.ClientSafePipeHandle.DangerousGetHandle()), image)
        var observed = false
        var status = -1
        try {
            CloseChildEnds(input, output, error)
            observed = WaitForUnixRoot(pid, timer, timeout)
        } finally {
            // Leave the root waitable until after signaling the group, so its
            // PID cannot be reused as a different group leader in between.
            let _ = UnixSpawnNative.Kill(-pid, 9)
            status = ReapUnixRoot(pid)
        }
        return if observed && status == 0 { ReadReply(output) } else { nil }
    }

    private func CloseChildEnds(input AnonymousPipeServerStream, output AnonymousPipeServerStream,
                                error AnonymousPipeServerStream) {
        input.DisposeLocalCopyOfClientHandle()
        input.Dispose()
        output.DisposeLocalCopyOfClientHandle()
        error.DisposeLocalCopyOfClientHandle()
    }

    private func WaitForUnixRoot(pid int32, timer Stopwatch, timeout TimeSpan) bool {
        let info = Marshal.AllocHGlobal(256)
        try {
            while timer.Elapsed < timeout {
                Marshal.WriteInt32(info, 0, 0)
                // P_PID; WEXITED | WNOHANG | WNOWAIT (the flags differ by OS).
                let result = if OperatingSystem.IsMacOS() { UnixSpawnNative.MacWaitId(1, uint32(pid), info, 0x25) }
                             else { UnixSpawnNative.LinuxWaitId(1, uint32(pid), info, 0x1000005) }
                if result == 0 {
                    if Marshal.ReadInt32(info, 0) != 0 { return true }
                } else if Marshal.GetLastPInvokeError() != 4 {
                    throw Win32Exception(Marshal.GetLastPInvokeError(), "Could not observe the containment probe.")
                }
                Thread.Sleep(10)
            }
            return false
        } finally {
            Marshal.FreeHGlobal(info)
        }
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
