package Galaxy.Sdk.Tests

import Galaxy.Base.Strings
import Galaxy.ProcessSupport
import Galaxy.Sdk
import Galaxy.Testing.Common
import Microsoft.Win32.SafeHandles
import System
import System.Collections.Generic
import System.Diagnostics
import System.IO
import System.IO.Pipes
import System.Runtime.InteropServices
import System.Threading
import System.Threading.Tasks
import Xunit

public class SdkProcessLaunchTests {
    @Fact
    public func WindowsStartupInfoMatchesNativeSizeAndOffsets() {
        let wide = IntPtr.Size == 8
        Assert.Equal(wide ? 112 : 72, Marshal.SizeOf[WindowsStartupInfoEx]())
        Assert.Equal(wide ? 80 : 56, Marshal.OffsetOf[WindowsStartupInfoEx]("Input").ToInt32())
        Assert.Equal(wide ? 104 : 68, Marshal.OffsetOf[WindowsStartupInfoEx]("Attributes").ToInt32())
    }

    @Theory
    @InlineData("", "\"\"")
    @InlineData("plain", "plain")
    @InlineData("two words", "\"two words\"")
    @InlineData("a\"b", "\"a\\\"b\"")
    @InlineData("a\\\"b", "\"a\\\\\\\"b\"")
    @InlineData("plain\\", "plain\\")
    @InlineData("two words\\", "\"two words\\\\\"")
    public func BuildsEscapedProcessArguments(argument string, expected string) {
        let launch = SdkProcessLaunch("galaxy-runtime", []string{"first", argument, "last"}, true)
        Assert.Equal("first $expected last", launch.StartInfo.Arguments)
    }

    @Fact
    public func SuppliedMapReplacesInheritedEnvironment() {
        let supplied = Dictionary[string, string]()
        supplied.Add("ONLY", "explicit")
        let launch = SdkProcessLaunch("galaxy-runtime", Array.Empty[string](), false, supplied, memoryLimit: 268435456L)
        let start = launch.StartInfo
        Assert.False(start.UseShellExecute)
        Assert.True(start.CreateNoWindow)
        Assert.False(start.RedirectStandardInput)
        Assert.True(start.RedirectStandardOutput && start.RedirectStandardError)
        Assert.Equal(2, start.Environment.Count)
        Assert.Equal("explicit", start.Environment["ONLY"])
        Assert.Equal("10000000", start.Environment["DOTNET_GCHeapHardLimit"])
        Assert.Single(supplied)
        let empty = SdkProcessLaunch("galaxy-runtime", Array.Empty[string](), true, Dictionary[string, string]())
        Assert.Empty(empty.StartInfo.Environment)
        Assert.True(empty.StartInfo.RedirectStandardInput)
    }

    @Fact
    public async func StdioLaunchUsesTheSelectedEnvironmentAndPipes() Task {
        await RunSpawnProbeAsync("--sdk-stdio-launch")
    }

    @Fact
    public async func DisposingStdioTerminatesAndReapsTheLiveChild() Task {
        await RunSpawnProbeAsync("--sdk-dispose-live-child")
    }

    @OsFact(TestOs.Windows, "Needs Windows inherit-all process creation.")
    public async func WindowsInheritAllLaunchBeforeDuplicationDoesNotDelayEof() Task {
        await RunSpawnProbeAsync("--sdk-inherit-all")
    }

    @OsFact(TestOs.Unix, "Uses a Unix pipe source at descriptor zero.")
    public async func UnixSpawnPromotesAChildPipeAtDescriptorZero() Task {
        await RunSpawnProbeAsync("--sdk-low-stdio-fd", keepStdinOpen: true)
    }

    @Fact
    public async func LinuxLegacySpawnWorksWithASoftLimitBelowTheHardLimit() Task {
        if OperatingSystem.IsLinux() { await RunSpawnProbeAsync("--linux-spawn-with-lowered-nofile") }
    }

    @Fact
    public async func LinuxSpawnClosesDescriptorsOpenedBeforeTheSoftLimitWasLowered() Task {
        if OperatingSystem.IsLinux() { await RunSpawnProbeAsync("--linux-spawn-closes-high-fd") }
    }

    @OsFact(TestOs.Linux, "Uses Linux descriptor snapshots and resource limits.")
    public async func LinuxDescriptorIsolationRefusesUnsafeLaunchWithCatalogForms() Task {
        let output = await RunSpawnProbeAsync("--linux-spawn-refuses-descriptors")
        let lines = output.Split('\n', StringSplitOptions.RemoveEmptyEntries)
        Assert.Equal(InterfaceStrings.Format(StringKeys.S16_030, 1), lines[0])
        Assert.Equal("Cannot start the runtime: the open descriptors cannot be listed", lines[0])
        let glibc = SdkUnixSpawn.LinuxUsesGlibc()
        Assert.Equal(if glibc { 6 } else { 5 }, lines.Length)
        let fd = lines[1]
        if glibc {
            Assert.Equal(InterfaceStrings.Format(StringKeys.S16_030, []StringSlot{StringSlot("n", fd)}), lines[2])
            Assert.Equal("Cannot start the runtime: descriptor $fd is open without close-on-exec and cannot be closed in the child", lines[2])
        }
        let keyFailure = lines[lines.Length - 3]
        Assert.Equal(InterfaceStrings.Format(StringKeys.S16_030, 2, []StringSlot{StringSlot("n", fd)}), keyFailure)
        Assert.Equal("Cannot start the runtime: key descriptor $fd is at or above the soft descriptor limit", keyFailure)
        Assert.Equal(keyFailure, lines[lines.Length - 2])
        Assert.Equal(keyFailure, lines[lines.Length - 1])
    }

    @OsFact(TestOs.Unix, "Inherits a Unix key descriptor at its original number.")
    public async func UnixStdioChildInheritsOnlyItsPipesAndTheKeyDescriptor() Task {
        await RunSpawnProbeAsync("--unix-spawn-with-key-fd")
    }

    @Fact
    public async func MacChildWithoutAStdinPipeInheritsStdin() Task {
        if OperatingSystem.IsMacOS() {
            await RunSpawnProbeAsync("--mac-spawn-inherits-stdin", "sdk inherited stdin")
        }
    }

    @Fact
    public async func MacChildUsesDevNullWhenTheInheritedDescriptorIsUnavailable() Task {
        if OperatingSystem.IsMacOS() {
            await RunSpawnProbeAsync("--mac-spawn-with-unavailable-stdin", keepStdinOpen: true)
        }
    }

    private let probeCleanupTimeout TimeSpan = TimeSpan.FromSeconds(5)

    private async func DrainProbeAsync(stream Task[string]) Task[string] {
        try {
            return await stream.WaitAsync(probeCleanupTimeout)
        } catch (e Exception) {
            return "<unavailable: ${e.GetType().Name}>"
        }
    }

    private async func RunSpawnProbeAsync(argument string, stdin string? = nil, keepStdinOpen bool = false) Task[string] {
        let start = ProcessStartInfo{
            FileName: Environment.GetEnvironmentVariable("DOTNET_HOST_PATH") ?? "dotnet",
            UseShellExecute: false, RedirectStandardError: true, RedirectStandardOutput: true,
            RedirectStandardInput: stdin != nil || keepStdinOpen
        }
        start.ArgumentList.Add(Path.Combine(AppContext.BaseDirectory, "SdkTrimProbe.dll"))
        start.ArgumentList.Add(argument)
        using let probe = Process.Start(start) ?? throw InvalidOperationException("Could not start the SDK spawn probe.")
        let output = probe.StandardOutput.ReadToEndAsync()
        let error = probe.StandardError.ReadToEndAsync()
        try {
            if let text = stdin {
                await probe.StandardInput.WriteLineAsync(text).WaitAsync(TestWatchdog.Timeout)
                probe.StandardInput.Close()
            }
            try {
                await probe.WaitForExitAsync().WaitAsync(TestWatchdog.Timeout)
            } catch (e TimeoutException) {
                var cleanup = ""
                try {
                    probe.Kill(entireProcessTree: true)
                    await probe.WaitForExitAsync().WaitAsync(probeCleanupTimeout)
                } catch (cleanupError Exception) {
                    cleanup = " cleanup failed: ${cleanupError.GetType().Name}: ${cleanupError.Message}"
                }
                let stdout = await DrainProbeAsync(output)
                let stderr = await DrainProbeAsync(error)
                throw TimeoutException("SDK spawn probe '$argument' did not exit.$cleanup stdout: $stdout stderr: $stderr", e)
            }
            let stderr = await DrainProbeAsync(error)
            Assert.True(probe.ExitCode == 0, stderr)
            try {
                return await output.WaitAsync(TestWatchdog.Timeout)
            } catch (e TimeoutException) {
                throw TimeoutException("SDK spawn probe '$argument' exited but its stdout did not close. stderr: $stderr", e)
            }
        } finally {
            if !probe.HasExited { probe.Kill(entireProcessTree: true) }
        }
    }

    @Fact
    public async func LinuxChildDoesNotHoldAnUnrelatedPipeOpen() Task {
        if !OperatingSystem.IsLinux() { return }
        using let input = AnonymousPipeServerStream(PipeDirection.Out, HandleInheritability.None)
        using let output = AnonymousPipeServerStream(PipeDirection.In, HandleInheritability.None)
        using let unrelated = AnonymousPipeServerStream(PipeDirection.In, HandleInheritability.None)
        let launch = SdkProcessLaunch("/bin/cat", Array.Empty[string](), true, Dictionary[string, string]())
        let fd = DuplicateInheritable(unrelated.ClientSafePipeHandle.DangerousGetHandle().ToInt32(), 0, 3)
        Assert.True(fd >= 3)
        using let inheritable = SafeFileHandle(IntPtr(fd), true)
        unrelated.DisposeLocalCopyOfClientHandle()
        let outputFd = output.ClientSafePipeHandle.DangerousGetHandle().ToInt32()
        let pid = launch.SpawnUnix(outputFd, outputFd, input.ClientSafePipeHandle.DangerousGetHandle().ToInt32())
        try {
            inheritable.Dispose()
            input.DisposeLocalCopyOfClientHandle()
            output.DisposeLocalCopyOfClientHandle()
            using let deadline = CancellationTokenSource(TimeSpan.FromSeconds(15))
            let bytes = [1]uint8
            // The child is still waiting on its own stdin when the unrelated pipe reaches EOF.
            Assert.Equal(0, await unrelated.ReadAsync(bytes, 0, 1, deadline.Token).WaitAsync(deadline.Token))
            input.WriteByte(42)
            Assert.Equal(1, await output.ReadAsync(bytes, 0, 1, deadline.Token).WaitAsync(deadline.Token))
            Assert.Equal(uint8(42), bytes[0])
        } finally {
            input.Dispose()
            let status = await Task.Run(() -> Wait(pid, false)).WaitAsync(TimeSpan.FromSeconds(15))
            Assert.Equal(0, status)
        }
    }

    @Fact
    public async func UnixChildOwnsItsProcessGroupAndUsesMappedPipes() Task {
        let mac = OperatingSystem.IsMacOS()
        if !mac && !OperatingSystem.IsLinux() { return }
        using let input = AnonymousPipeServerStream(PipeDirection.Out, HandleInheritability.None)
        using let output = AnonymousPipeServerStream(PipeDirection.In, HandleInheritability.None)
        let launch = SdkProcessLaunch("/bin/cat", Array.Empty[string](), true, Dictionary[string, string]())
        let inputFd = input.ClientSafePipeHandle.DangerousGetHandle().ToInt32()
        let outputFd = output.ClientSafePipeHandle.DangerousGetHandle().ToInt32()
        let pid = launch.SpawnUnix(outputFd, outputFd, inputFd)
        let childGroup = mac ? DarwinGroup(pid) : LinuxGroup(pid)
        input.DisposeLocalCopyOfClientHandle()
        output.DisposeLocalCopyOfClientHandle()
        try {
            Assert.Equal(pid, childGroup)
            input.WriteByte(42)
            using let deadline = CancellationTokenSource(TimeSpan.FromSeconds(15))
            let bytes = [1]uint8
            Assert.Equal(1, await output.ReadAsync(bytes, 0, bytes.Length, deadline.Token).WaitAsync(deadline.Token))
            Assert.Equal(uint8(42), bytes[0])
        } finally {
            input.Dispose()
            let status = await Task.Run(() -> Wait(pid, mac)).WaitAsync(TimeSpan.FromSeconds(15))
            Assert.Equal(0, status)
        }
    }

    private func Wait(pid int32, mac bool) int32 {
        for {
            var status int32
            let result = mac ? DarwinWait(pid, out status, 0) : LinuxWait(pid, out status, 0)
            if result == pid { return status }
            if Marshal.GetLastPInvokeError() != 4 { throw InvalidOperationException("waitpid failed.") }
        }
    }

    shared {
        @DllImport("libc", EntryPoint: "fcntl")
        private func DuplicateInheritable(fd int32, command int32, minimum int32) int32;
        @DllImport("libc", EntryPoint: "getpgid")
        private func LinuxGroup(pid int32) int32;
        @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "getpgid")
        private func DarwinGroup(pid int32) int32;
        @DllImport("libc", EntryPoint: "waitpid", SetLastError: true)
        private func LinuxWait(pid int32, out status int32, flags int32) int32;
        @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "waitpid", SetLastError: true)
        private func DarwinWait(pid int32, out status int32, flags int32) int32;
    }
}
