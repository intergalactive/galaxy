package Galaxy.Base.Tests

import Galaxy.Base.Processes
import Galaxy.Testing.Common
import System
import System.ComponentModel
import System.Diagnostics
import System.Globalization
import System.IO
import System.Runtime.InteropServices
import System.Text.Json
import System.Threading
import System.Threading.Tasks
import Xunit
import Xunit.Sdk

public class IdleStartupTests {
    @Fact
    public async func IdleStdioDoesNotOpenSocketsSpawnChildrenOrScanLaunchDirectories() Task {
        using let fixture = CreateFixture("idle-start")
        if !OperatingSystem.IsLinux() {
            await AssertIdleStdioAsync(fixture.Path)
            return
        }

        // Shield the external fixture from unprivileged recursive walkers.
        let boundary = fixture.ChildPath("launch")
        let unlistable = UnixFileMode.UserWrite | UnixFileMode.UserExecute
        let ownerOnly = unlistable | UnixFileMode.UserRead
        let _ = Directory.CreateDirectory(boundary, unlistable)
        try {
            File.SetUnixFileMode(boundary, unlistable)
            let work = Path.Combine(boundary, "work")
            let _ = Directory.CreateDirectory(work, ownerOnly)
            File.SetUnixFileMode(work, ownerOnly)
            await AssertIdleStdioAsync(work)
        } finally {
            File.SetUnixFileMode(boundary, ownerOnly)
        }
    }

    private async func AssertIdleStdioAsync(work string) Task {
        let data = WrapperArgumentTests.PrivateDataDirectory(Path.Combine(work, "data"))
        let probes = Path.Combine(work, "unrelated")
        let _ = Directory.CreateDirectory(probes)
        File.WriteAllText(Path.Combine(probes, "canary"), "not startup configuration")
        using let scans = OperatingSystem.IsLinux() ? DirectoryReadProbe([]string{work, data, probes}) : nil
        using let timeout = CancellationTokenSource(TestLiveness.Watchdog)
        let token = timeout.Token
        let info = ProcessStartInfo{
            FileName: RepoPaths.ResolveDotnetPath(), WorkingDirectory: work, UseShellExecute: false,
            RedirectStandardInput: true, RedirectStandardOutput: true, RedirectStandardError: true
        }
        for arg in []string{ClockHookTests.FixtureDll("galaxy-runtime"), "--stdio", "--framing", "ndjson",
                            "--data-dir", data, "--test-wrapper-idle-ready"} {
            info.ArgumentList.Add(arg)
        }
        // The Windows PowerShell prewarm is a specified background warmup that starts a contained child.
        // Turn it off so this check still proves that everything else waits for the first request.
        if OperatingSystem.IsWindows() { info.ArgumentList.Add("--no-eager-powershell-resolution") }
        // The CLR's diagnostic socket, clock hook and test observer are not part of this launch.
        info.Environment["DOTNET_EnableDiagnostics"] = "0"
        info.Environment["GALAXY_RUNTIME_PROCESS_FILE_LOGGING"] = "0"
        let _ = info.Environment.Remove("GALAXY_CONNECTION_TOKEN")
        let _ = info.Environment.Remove(Galaxy.Base.Time.RuntimeClock.HookEnvironmentVariable)
        using let process = Process.Start(info)!!
        try {
            Assert.Equal("idle-reader-ready", await process.StandardError.ReadLineAsync(token))
            if OperatingSystem.IsLinux() {
                CheckLinux(process.Id)
            } else if OperatingSystem.IsMacOS() {
                await CheckMacAsync(process.Id, token)
            } else if OperatingSystem.IsWindows() {
                await CheckWindowsAsync(process, token)
            } else { Assert.Fail("No idle startup probe for this operating system.") }
            scans?.AssertNoDirectoryAccess()

            await process.StandardInput.WriteLineAsync(
                "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"ping\",\"params\":{}}".AsMemory(), token)
            await process.StandardInput.FlushAsync(token)
            let reply = JsonElement.Parse(Assert.IsType[string](await process.StandardOutput.ReadLineAsync(token)))
            Assert.Equal(1, reply.GetProperty("id").GetInt32())
            Assert.Equal("pong", reply.GetProperty("result").GetProperty("message").GetString())
            process.StandardInput.Close()
            await process.WaitForExitAsync(token)
            Assert.Equal(0, process.ExitCode)
        } finally {
            if !process.HasExited {
                process.Kill(entireProcessTree: true)
                await process.WaitForExitAsync(CancellationToken.None)
            }
        }
    }

    @Fact
    public func DirectoryReadProbeIgnoresFileReadsButRejectsListings() {
        if !OperatingSystem.IsLinux() { return }
        using let work = CreateFixture("idle-directory-probe")
        let settings = work.ChildPath("settings.json")
        File.WriteAllText(settings, "{}")
        using let scans = DirectoryReadProbe([]string{work.Path})
        Assert.Equal("{}", File.ReadAllText(settings))
        scans.AssertNoDirectoryAccess()

        let _ = File.ReadAllText(settings)
        Assert.Contains(settings, Directory.GetFileSystemEntries(work.Path))
        let error = Assert.Throws[IOException](scans.AssertNoDirectoryAccess)
        Assert.Contains("Unexpected directory access", error.Message, StringComparison.Ordinal)
    }

    @Fact
    public func LinuxDirectoryProbeUsesExternalTempParentWhenConfiguredTempIsInCheckout() {
        if !OperatingSystem.IsLinux() { return }
        using let scratch = TestTempDirectory("idle-fixture-roots")
        let root = ResolveLinuxPath(scratch.Path)!!
        let checkout = Directory.CreateDirectory(Path.Combine(root, "checkout")).FullName
        let inside = Directory.CreateDirectory(Path.Combine(checkout, "temp")).FullName
        let outside = Directory.CreateDirectory(Path.Combine(root, "checkout-temp")).FullName
        let alias = Directory.CreateSymbolicLink(Path.Combine(root, "alias"), checkout).FullName

        using let fixture = CreateLinuxFixture("idle-start", alias,
            []string{checkout, inside, Path.Combine(alias, "temp"), outside})
        Assert.Equal(outside, Directory.GetParent(fixture.Path)!!.FullName)
    }

    @Theory
    @InlineData("99", false)
    @InlineData("100", true)
    @InlineData("101", true)
    @InlineData("null", true)
    public func WindowsChildProbeDiscardsOnlyOlderParentPidMatches(childCreationTicks string, rejected bool) {
        let rows = JsonElement.Parse(
            "[{\"ProcessId\":42,\"Name\":\"dotnet.exe\",\"CreationTicks\":100}," +
            "{\"ProcessId\":43,\"Name\":\"unexpected.exe\",\"CreationTicks\":" + childCreationTicks + "}]")
        if rejected {
            let error = Assert.Throws[TrueException](() -> AssertNoUnexpectedWindowsChildren(rows, 42))
            Assert.Contains("unexpected.exe", error.Message, StringComparison.Ordinal)
        } else {
            AssertNoUnexpectedWindowsChildren(rows, 42)
        }
    }

    private func CreateFixture(prefix string) TestTempDirectory {
        if !OperatingSystem.IsLinux() { return TestTempDirectory(prefix) }
        return CreateLinuxFixture(prefix, RepoPaths.FindRepoRoot(), []string{Path.GetTempPath(), "/tmp", "/dev/shm"})
    }

    private func CreateLinuxFixture(prefix string, repoRoot string, candidates []string) TestTempDirectory {
        guard let checkout = ResolveLinuxPath(repoRoot) else {
            throw IOException("Cannot resolve the checkout root '$repoRoot'.")
        }
        let checkoutPrefix = if Path.EndsInDirectorySeparator(checkout) { checkout } else { checkout + "/" }
        var creationError Exception? = nil
        for candidate in candidates {
            guard let parent = ResolveLinuxPath(candidate) else { continue }
            if parent == checkout || parent.StartsWith(checkoutPrefix, StringComparison.Ordinal) ||
                !Directory.Exists(parent) { continue }
            try { return TestTempDirectory(prefix, parent) }
            catch (error Exception) when (error is IOException or UnauthorizedAccessException) { creationError = error }
        }
        throw IOException("Cannot create a directory probe fixture outside the checkout '$checkout'.", creationError)
    }

    shared {
        private func ResolveLinuxPath(path string) string? {
            let result = RealPath(path, IntPtr.Zero)
            if result == IntPtr.Zero { return nil }
            try { return Marshal.PtrToStringUTF8(result) }
            finally { FreeNative(result) }
        }

        @DllImport("libc", EntryPoint: "realpath")
        private func RealPath(path string, resolved IntPtr) IntPtr;
        @DllImport("libc", EntryPoint: "free")
        private func FreeNative(pointer IntPtr);
    }

    private func CheckLinux(pid int32) {
        for path in Directory.EnumerateFileSystemEntries("/proc/$pid/fd") {
            let target = FileInfo(path).LinkTarget
            Assert.False(target?.StartsWith("socket:[", StringComparison.Ordinal) == true, "Unexpected socket: $path -> $target")
        }
        for thread in LinuxProcfs.ReadTaskDirectories("/proc/$pid/task") {
            Assert.True(string.IsNullOrWhiteSpace(LinuxProcfs.ReadThreadChildren(thread)), "Child of $thread")
        }
    }

    private async func CheckMacAsync(pid int32, token CancellationToken) Task {
        let descriptors = await InspectAsync("/usr/sbin/lsof", []string{"-nP", "-p", "$pid", "-Fft"}, token)
        Assert.Contains("\nf", descriptors, StringComparison.Ordinal)
        for line in Lines(descriptors) {
            Assert.False(line is "tIPv4" or "tIPv6" or "tunix" or "tsock" or "tKERN_CTL" or "tNDRV",
                "Unexpected socket descriptor in lsof output: $line")
        }
        let parents = await InspectAsync("/bin/ps", []string{"-ax", "-o", "ppid="}, token)
        Assert.DoesNotContain(pid.ToString(CultureInfo.InvariantCulture), Lines(parents))
    }

    private async func CheckWindowsAsync(process Process, token CancellationToken) Task {
        let endpointTable = await InspectAsync("netstat.exe", []string{"-ano"}, token)
        let pid = process.Id
        let owner = pid.ToString(CultureInfo.InvariantCulture)
        Assert.False(string.IsNullOrWhiteSpace(endpointTable))
        for line in Lines(endpointTable) {
            let fields = line.Split(default([]char), StringSplitOptions.RemoveEmptyEntries)
            if fields[0] is "TCP" or "UDP" { Assert.NotEqual(owner, fields[fields.Length - 1]) }
        }
        // Use the same CIM snapshot and timestamp precision for the runtime and its candidate children.
        let dollar = "$"
        let rows = await InspectAsync("powershell.exe", []string{"-NoProfile", "-NonInteractive", "-Command",
            "${dollar}ErrorActionPreference = 'Stop'; ConvertTo-Json -Compress -InputObject @(Get-CimInstance Win32_Process " +
            "-Filter 'ProcessId = $owner OR ParentProcessId = $owner' | Select-Object ProcessId, Name, CommandLine, " +
            "@{Name='CreationTicks'; Expression={ if (${dollar}_.CreationDate) { ${dollar}_.CreationDate.ToUniversalTime().Ticks } }})"},
            token)
        Assert.False(process.HasExited, "Runtime exited during the Windows idle probe.")
        AssertNoUnexpectedWindowsChildren(JsonElement.Parse(rows), pid)
    }

    private func AssertNoUnexpectedWindowsChildren(rows JsonElement, pid int32) {
        let parent = Assert.Single(rows.EnumerateArray(), row -> row.GetProperty("ProcessId").GetInt32() == pid)
        let parentCreated = parent.GetProperty("CreationTicks").GetInt64()
        for child in rows.EnumerateArray() {
            if child.GetProperty("ProcessId").GetInt32() == pid { continue }
            let created = child.GetProperty("CreationTicks")
            // ParentProcessId can refer to a former owner of this PID. Ties or missing times cannot rule out a child.
            if created.ValueKind == JsonValueKind.Number && created.GetInt64() < parentCreated { continue }
            // Windows can create a console host on behalf of the runtime.
            let name = child.GetProperty("Name").GetString()
            Assert.True(string.Equals(name, "conhost.exe", StringComparison.OrdinalIgnoreCase),
                "Unexpected child process: $child")
        }
    }

    private func Lines(output string) []string -> output.Split('\n', StringSplitOptions.RemoveEmptyEntries |
        StringSplitOptions.TrimEntries)

    private async func InspectAsync(tool string, args []string, token CancellationToken) Task[string] {
        let info = ProcessStartInfo{FileName: tool, UseShellExecute: false, RedirectStandardOutput: true,
            RedirectStandardError: true, CreateNoWindow: true}
        for arg in args { info.ArgumentList.Add(arg) }
        using let process = Process.Start(info)!!
        try {
            let stdout = process.StandardOutput.ReadToEndAsync(token)
            let stderr = process.StandardError.ReadToEndAsync(token)
            await process.WaitForExitAsync(token)
            Assert.True(process.ExitCode == 0, await stderr)
            return await stdout
        } finally {
            if !process.HasExited { process.Kill(entireProcessTree: true) }
        }
    }
}

internal class DirectoryReadProbe : IDisposable {
    private const NonBlocking int32 = 0x800
    private const CloseOnExec int32 = 0x80000
    private const Access uint32 = 1U
    private const OnlyDirectory uint32 = 0x01000000U
    private const IsDirectory uint32 = 0x40000000U
    private const QueueOverflow uint32 = 0x00004000U
    private const EventHeaderSize int32 = 16
    private const Interrupted int32 = 4
    private const WouldBlock int32 = 11
    private let fd int32

    internal init(paths []string) {
        fd = Open(CloseOnExec | NonBlocking)
        if fd < 0 { throw Win32Exception(Marshal.GetLastPInvokeError()) }
        try {
            for path in paths {
                if Watch(fd, path, Access | OnlyDirectory) < 0 { throw Win32Exception(Marshal.GetLastPInvokeError()) }
            }
        } catch {
            Dispose()
            rethrow
        }
    }

    internal func AssertNoDirectoryAccess() {
        let buffer = [4096]uint8
        for {
            let count = Read(fd, buffer, nuint(buffer.Length))
            if count < nint(0) {
                let error = Marshal.GetLastPInvokeError()
                if error == WouldBlock { return }
                if error == Interrupted { continue }
                throw Win32Exception(error)
            }
            if count == nint(0) { throw IOException("Unexpected EOF reading inotify events.") }
            let end = int32(count)
            var offset = 0
            // Each native-endian inotify_event has a fixed header and an optional padded name.
            while offset < end {
                if end - offset < EventHeaderSize { throw IOException("Incomplete inotify event header.") }
                let mask = BitConverter.ToUInt32(buffer, offset + 4)
                let nameLength = BitConverter.ToUInt32(buffer, offset + 12)
                offset += EventHeaderSize
                if nameLength > uint32(end - offset) { throw IOException("Incomplete inotify event name.") }
                if (mask & QueueOverflow) != 0U { throw IOException("Inotify queue overflow; directory observation is incomplete.") }
                if (mask & (Access | IsDirectory)) == (Access | IsDirectory) {
                    throw IOException("Unexpected directory access in the inotify watch.")
                }
                offset += int32(nameLength)
            }
        }
    }

    public func Dispose() { let _ = Close(fd) }

    shared {
        @DllImport("libc", EntryPoint: "inotify_init1", SetLastError: true)
        private func Open(flags int32) int32;
        @DllImport("libc", EntryPoint: "inotify_add_watch", SetLastError: true)
        private func Watch(fd int32, path string, mask uint32) int32;
        @DllImport("libc", EntryPoint: "read", SetLastError: true)
        private func Read(fd int32, @Out buffer []uint8, length nuint) nint;
        @DllImport("libc", EntryPoint: "close")
        private func Close(fd int32) int32;
    }
}
