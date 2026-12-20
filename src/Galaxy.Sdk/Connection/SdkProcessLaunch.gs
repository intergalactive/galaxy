package Galaxy.Sdk

import Galaxy.Base.Strings
import Galaxy.ProcessSupport
import Microsoft.Win32.SafeHandles
import System
import System.Collections.Generic
import System.ComponentModel
import System.Diagnostics
import System.Globalization
import System.IO
import System.Runtime.InteropServices
import System.Text

internal class SdkProcessLaunch {
    private const LinuxKeyStagingFd int32 = 3
    private let argv List[string] = List[string]()
    private let keyFd int32?
    internal prop StartInfo ProcessStartInfo { get; }
    internal prop WindowsEnvironment IReadOnlyDictionary[string, string]? { get; }

    internal init(fileName string, arguments IEnumerable[string], stdio bool,
                  environment IReadOnlyDictionary[string, string]? = nil,
                  workingDirectory string? = nil, memoryLimit int64? = nil, nativeWindows bool = false,
                  keyFd int32? = nil) {
        this.keyFd = keyFd
        StartInfo = ProcessStartInfo(fileName)
        StartInfo.UseShellExecute = false
        StartInfo.CreateNoWindow = true
        StartInfo.RedirectStandardInput = stdio
        StartInfo.RedirectStandardOutput = true
        StartInfo.RedirectStandardError = true
        StartInfo.WorkingDirectory = workingDirectory ?? ""
        argv.Add(fileName)
        let command = StringBuilder()
        for argument in arguments {
            if command.Length != 0 { let _ = command.Append(' ') }
            WindowsArgumentEscaper.AppendQuotedArgument(command, argument)
            argv.Add(argument)
        }
        StartInfo.Arguments = command.ToString()
        if nativeWindows {
            // ProcessStartInfo.Environment first imports the parent and throws on case collisions.
            WindowsEnvironment = environment ?? throw ArgumentNullException("environment")
            return
        }
        if let supplied = environment {
            StartInfo.Environment.Clear()
            for entry in supplied { StartInfo.Environment.Add(entry.Key, entry.Value) }
        }
        if let limit = memoryLimit {
            StartInfo.Environment["DOTNET_GCHeapHardLimit"] = limit.ToString("X", CultureInfo.InvariantCulture)
        }
    }

    internal func PinKeyDescriptor() SafeFileHandle? {
        guard let fd = keyFd else { return nil }
        if fd < 3 { throw ArgumentException("The secret-store key descriptor cannot replace child stdio.") }
        let linux = RuntimeInformation.IsOSPlatform(OSPlatform.Linux)
        if linux { SdkUnixSpawn.ValidateLinuxKeyDestination(fd) }
        let minimum = linux ? LinuxKeyStagingFd + 1 : 3
        return SafeFileHandle(nint(SdkUnixSpawn.DuplicateCloseOnExec(fd, minimum: minimum)), true)
    }

    // The launcher supplies live child pipe ends and owns reaping.
    internal func SpawnUnix(stdoutFd int32, stderrFd int32, stdinFd int32 = -1, useLinuxCloseFrom bool = true,
                            macStdinSource int32 = 0, keySource SafeFileHandle? = nil,
                            linuxDescriptorDirectory string = "/proc/thread-self/fd") int32 {
        let mac = RuntimeInformation.IsOSPlatform(OSPlatform.OSX)
        if !mac && !RuntimeInformation.IsOSPlatform(OSPlatform.Linux) {
            throw PlatformNotSupportedException()
        }
        if !Path.IsPathRooted(argv[0]) {
            throw ArgumentException("Unix SDK spawning requires an absolute executable path.")
        }
        if stdoutFd < 0 || stderrFd < 0 || (StartInfo.RedirectStandardInput ? stdinFd < 0 : stdinFd != -1) {
            throw ArgumentException("Invalid child redirection descriptors.")
        }
        // A pipe can take a closed std fd. Move sources out of the range that dup2 rewrites.
        using let stdoutCopy = DuplicateLowDescriptor(stdoutFd)
        using let stderrCopy = DuplicateLowDescriptor(stderrFd)
        using let stdinCopy = DuplicateLowDescriptor(stdinFd)
        let childStdout = stdoutCopy?.DangerousGetHandle().ToInt32() ?? stdoutFd
        let childStderr = stderrCopy?.DangerousGetHandle().ToInt32() ?? stderrFd
        let inheritedStdin = mac && stdinFd < 0 ? SdkUnixSpawn.DuplicateCloseOnExec(macStdinSource, allowMissing: true) : -1
        try {
            let env = List[string]()
            for entry in StartInfo.Environment { env.Add("${entry.Key}=${entry.Value}") }
            if !string.IsNullOrEmpty(StartInfo.WorkingDirectory) && StartInfo.WorkingDirectory.IndexOf('\0') >= 0 {
                throw ArgumentException("A process working directory cannot contain NUL.")
            }
            using let arguments = SdkNativeStringVector(argv)
            using let environment = SdkNativeStringVector(env)
            // Opaque spawn structures fit within this aligned allocation on Linux and macOS.
            let attributes = Marshal.AllocHGlobal(512)
            try {
                Check(SdkUnixSpawn.AttrInit(attributes), "posix_spawnattr_init")
                try {
                    Check(SdkUnixSpawn.AttrSetFlags(attributes, mac ? int16(0x4002) : int16(2)), "posix_spawnattr_setflags")
                    Check(SdkUnixSpawn.AttrSetGroup(attributes, 0), "posix_spawnattr_setpgroup")
                    let childStdin = stdinCopy?.DangerousGetHandle().ToInt32() ?? (stdinFd >= 0 ? stdinFd : inheritedStdin)
                    return SpawnWithActions(attributes, arguments, environment, childStdout, childStderr, childStdin,
                        mac, useLinuxCloseFrom, keySource, linuxDescriptorDirectory)
                } finally { let _ = SdkUnixSpawn.AttrDestroy(attributes) }
            } finally { Marshal.FreeHGlobal(attributes) }
        } finally {
            if inheritedStdin >= 3 { SdkUnixSpawn.CloseMacDescriptor(inheritedStdin) }
        }
    }

    private func DuplicateLowDescriptor(fd int32) SafeFileHandle? ->
        fd >= 0 && fd < 3 ? SafeFileHandle(nint(SdkUnixSpawn.DuplicateCloseOnExec(fd)), true) : nil

    private func SpawnWithActions(attributes nint, arguments SdkNativeStringVector,
                                  environment SdkNativeStringVector, stdoutFd int32, stderrFd int32, stdinFd int32,
                                  mac bool, useLinuxCloseFrom bool, keySource SafeFileHandle?,
                                  linuxDescriptorDirectory string) int32 {
        let actions = Marshal.AllocHGlobal(512)
        try {
            Check(SdkUnixSpawn.ActionsInit(actions), "posix_spawn_file_actions_init")
            try {
                if stdinFd >= 3 {
                    Check(SdkUnixSpawn.Dup(actions, stdinFd, 0), "posix_spawn_file_actions_adddup2")
                } else {
                    using let devNull = SdkNativeStringVector([]string{"/dev/null"})
                    Check(SdkUnixSpawn.OpenStdin(actions, devNull.First), "posix_spawn_file_actions_addopen")
                }
                Check(SdkUnixSpawn.Dup(actions, stdoutFd, 1), "posix_spawn_file_actions_adddup2")
                Check(SdkUnixSpawn.Dup(actions, stderrFd, 2), "posix_spawn_file_actions_adddup2")
                if let fd = keyFd {
                    let destination = mac ? fd : LinuxKeyStagingFd
                    if !mac { SdkUnixSpawn.ValidateLinuxKeyDestination(fd) }
                    Check(SdkUnixSpawn.Dup(actions, keySource!!.DangerousGetHandle().ToInt32(), destination),
                          "posix_spawn_file_actions_adddup2")
                }
                if !mac {
                    // File actions run in order: preserve the key across close-from, then restore its number.
                    let first = keyFd == nil ? LinuxKeyStagingFd : LinuxKeyStagingFd + 1
                    SdkUnixSpawn.CloseLinuxDescriptors(actions, first, useLinuxCloseFrom, linuxDescriptorDirectory)
                    if let fd = keyFd {
                        if fd != LinuxKeyStagingFd {
                            Check(SdkUnixSpawn.Dup(actions, LinuxKeyStagingFd, fd), "posix_spawn_file_actions_adddup2")
                            Check(SdkUnixSpawn.CloseLinuxDescriptor(actions, LinuxKeyStagingFd),
                                  "posix_spawn_file_actions_addclose")
                        }
                    }
                }
                if StartInfo.WorkingDirectory.Length != 0 {
                    using let directory = SdkNativeStringVector([]string{StartInfo.WorkingDirectory})
                    try {
                        Check(SdkUnixSpawn.Chdir(actions, directory.First), "posix_spawn_file_actions_addchdir_np")
                    } catch (error EntryPointNotFoundException) {
                        throw GalaxyStartupException("Cannot start the runtime: this system does not support setting the child working directory.", error)
                    }
                }
                Check(SdkUnixSpawn.Spawn(out let pid, arguments.First, actions, attributes,
                    arguments.Pointer, environment.Pointer), "posix_spawn")
                return pid
            } finally { let _ = SdkUnixSpawn.ActionsDestroy(actions) }
        } finally { Marshal.FreeHGlobal(actions) }
    }

    private func Check(status int32, operation string) {
        if status != 0 { throw Win32Exception(status, "$operation failed (errno $status).") }
    }
}

internal class SdkNativeStringVector : IDisposable {
    private let strings List[nint] = List[nint]()
    internal prop Pointer nint { get; }
    internal prop First nint -> strings[0]

    internal init(values IReadOnlyList[string]) {
        Pointer = Marshal.AllocHGlobal(nint((int64(values.Count) + 1L) * int64(IntPtr.Size)))
        try {
            for index in 0 ... values.Count {
                let value = values[index]
                if value.IndexOf('\0') >= 0 { throw ArgumentException("A native process string cannot contain NUL.") }
                let bytes = Encoding.UTF8.GetBytes(value)
                let pointer = Marshal.AllocHGlobal(nint(bytes.LongLength + 1L))
                strings.Add(pointer)
                Marshal.Copy(bytes, 0, pointer, bytes.Length)
                Marshal.WriteByte(pointer, bytes.Length, 0)
                Marshal.WriteIntPtr(Pointer, index * IntPtr.Size, pointer)
            }
            Marshal.WriteIntPtr(Pointer, values.Count * IntPtr.Size, IntPtr.Zero)
        } catch (Exception) {
            Dispose()
            rethrow
        }
    }

    public func Dispose() {
        for pointer in strings { Marshal.FreeHGlobal(pointer) }
        Marshal.FreeHGlobal(Pointer)
    }
}

internal shared class SdkUnixSpawn {
    private let mac bool = RuntimeInformation.IsOSPlatform(OSPlatform.OSX)
    private const OpenFileLimit int32 = 7 // Linux RLIMIT_NOFILE
    private const GetDescriptorFlags int32 = 1 // F_GETFD
    private const CloseOnExec int32 = 1 // Linux FD_CLOEXEC
    private const BadDescriptor int32 = 9 // EBADF
    private const LinuxDupCloseOnExec int32 = 1030 // F_DUPFD_CLOEXEC
    private const MacDupCloseOnExec int32 = 67 // F_DUPFD_CLOEXEC
    private const Interrupted int32 = 4 // EINTR

    internal func AttrInit(attrs nint) int32 -> mac ? MacAttrInit(attrs) : LinuxAttrInit(attrs)
    internal func AttrDestroy(attrs nint) int32 -> mac ? MacAttrDestroy(attrs) : LinuxAttrDestroy(attrs)
    internal func AttrSetFlags(attrs nint, flags int16) int32 -> mac ? MacAttrSetFlags(attrs, flags) : LinuxAttrSetFlags(attrs, flags)
    internal func AttrSetGroup(attrs nint, group int32) int32 -> mac ? MacAttrSetGroup(attrs, group) : LinuxAttrSetGroup(attrs, group)
    internal func ActionsInit(actions nint) int32 -> mac ? MacActionsInit(actions) : LinuxActionsInit(actions)
    internal func ActionsDestroy(actions nint) int32 -> mac ? MacActionsDestroy(actions) : LinuxActionsDestroy(actions)
    internal func Dup(actions nint, source int32, destination int32) int32 ->
        mac ? MacDup(actions, source, destination) : LinuxDup(actions, source, destination)
    internal func DuplicateCloseOnExec(source int32, allowMissing bool = false, minimum int32 = 3) int32 {
        let arm = mac && RuntimeInformation.ProcessArchitecture == Architecture.Arm64
        for {
            let fd = if arm { MacFcntlArm64(source, MacDupCloseOnExec, 0, 0, 0, 0, 0, 0, nint(minimum)) }
                     else if mac { MacFcntl(source, MacDupCloseOnExec, minimum) }
                     else { LinuxFcntl(source, LinuxDupCloseOnExec, minimum) }
            if fd >= 0 { return fd }
            let error = Marshal.GetLastWin32Error()
            if allowMissing && error == BadDescriptor { return -1 }
            if error != Interrupted { throw Win32Exception(error, "Could not duplicate a runtime launch descriptor.") }
        }
    }
    internal func CloseMacDescriptor(fd int32) { let _ = MacClose(fd) }
    internal func OpenStdin(actions nint, path nint) int32 ->
        mac ? MacOpen(actions, 0, path, 0, 0) : LinuxOpen(actions, 0, path, 0, 0)
    internal func Chdir(actions nint, directory nint) int32 ->
        mac ? MacChdir(actions, directory) : LinuxChdir(actions, directory)
    internal func Spawn(out pid int32, file nint, actions nint, attrs nint, argv nint, envp nint) int32 ->
        mac ? MacSpawn(out pid, file, actions, attrs, argv, envp) : LinuxSpawn(out pid, file, actions, attrs, argv, envp)

    internal func CloseLinuxDescriptor(actions nint, fd int32) int32 -> LinuxClose(actions, fd)

    internal func ValidateLinuxKeyDestination(fd int32) {
        if uint64(fd) >= LinuxSoftFileLimit() {
            throw GalaxyStartupException(InterfaceStrings.Format(StringKeys.S16_030, 2,
                []StringSlot{StringSlot("n", fd.ToString(CultureInfo.InvariantCulture))}))
        }
    }

    private func LinuxSoftFileLimit() uint64 {
        if LinuxGetLimit(OpenFileLimit, out let limits) != 0 {
            throw Win32Exception(Marshal.GetLastWin32Error(), "getrlimit(RLIMIT_NOFILE) failed.")
        }
        return uint64(limits.Current)
    }

    internal func CloseLinuxDescriptors(actions nint, first int32, useCloseFrom bool, descriptorDirectory string) {
        if useCloseFrom {
            try {
                CheckCloseAction(LinuxCloseFrom(actions, first))
                return
            } catch (EntryPointNotFoundException) {
                // Fall back when libc does not expose a close-from action.
            }
        }
        let bound = LinuxUsesGlibc() ? LinuxSoftFileLimit() : uint64.MaxValue
        // Inspect the calling thread's table and spawn synchronously on that thread.
        let descriptors = SnapshotLinuxDescriptors(descriptorDirectory)
        descriptors.Sort()
        // Descending order avoids repeatedly relocating musl's private spawn error pipe.
        for var index = descriptors.Count - 1; index >= 0; index-- {
            let fd = descriptors[index]
            if fd < first { break }
            if !IsLinuxInheritable(fd) { continue }
            // Legacy glibc rejects even an open descriptor at or above its soft limit.
            if uint64(fd) >= bound { throw UnclosableDescriptor(fd) }
            let status = LinuxClose(actions, fd)
            if status != 0 && (status != BadDescriptor || IsLinuxInheritable(fd)) {
                throw UnclosableDescriptor(fd, Win32Exception(status))
            }
        }
    }

    internal func LinuxUsesGlibc() bool {
        try {
            let _ = LinuxGlibcVersion()
            return true
        } catch (EntryPointNotFoundException) {
            return false
        }
    }

    private func SnapshotLinuxDescriptors(directory string) List[int32] {
        try {
            let descriptors = List[int32]()
            for path in Directory.GetFileSystemEntries(directory) {
                if int32.TryParse(Path.GetFileName(path), NumberStyles.None, CultureInfo.InvariantCulture, out let fd) && fd >= 3 {
                    descriptors.Add(fd)
                }
            }
            return descriptors
        }
        catch (error IOException) { throw DescriptorListingFailed(error) }
        catch (error UnauthorizedAccessException) { throw DescriptorListingFailed(error) }
    }

    private func DescriptorListingFailed(error Exception) GalaxyStartupException ->
        GalaxyStartupException(InterfaceStrings.Format(StringKeys.S16_030, 1, []StringSlot{}), error)

    private func UnclosableDescriptor(fd int32, error Exception? = nil) GalaxyStartupException ->
        GalaxyStartupException(InterfaceStrings.Format(StringKeys.S16_030,
            []StringSlot{StringSlot("n", fd.ToString(CultureInfo.InvariantCulture))}), error)

    private func IsLinuxInheritable(fd int32) bool {
        for {
            let flags = LinuxDescriptorFlags(fd, GetDescriptorFlags)
            if flags >= 0 { return (flags & CloseOnExec) == 0 }
            let error = Marshal.GetLastWin32Error()
            if error == BadDescriptor { return false }
            if error != Interrupted { throw UnclosableDescriptor(fd, Win32Exception(error)) }
        }
    }

    private func CheckCloseAction(status int32) {
        if status != 0 { throw Win32Exception(status, "Could not isolate Linux SDK child descriptors.") }
    }

    @DllImport("libc", EntryPoint: "posix_spawnattr_init")
    private func LinuxAttrInit(attrs nint) int32;
    @DllImport("libc", EntryPoint: "posix_spawnattr_destroy")
    private func LinuxAttrDestroy(attrs nint) int32;
    @DllImport("libc", EntryPoint: "posix_spawnattr_setflags")
    private func LinuxAttrSetFlags(attrs nint, flags int16) int32;
    @DllImport("libc", EntryPoint: "posix_spawnattr_setpgroup")
    private func LinuxAttrSetGroup(attrs nint, group int32) int32;
    @DllImport("libc", EntryPoint: "posix_spawn_file_actions_init")
    private func LinuxActionsInit(actions nint) int32;
    @DllImport("libc", EntryPoint: "posix_spawn_file_actions_destroy")
    private func LinuxActionsDestroy(actions nint) int32;
    @DllImport("libc", EntryPoint: "posix_spawn_file_actions_adddup2")
    private func LinuxDup(actions nint, source int32, destination int32) int32;
    @DllImport("libc", EntryPoint: "posix_spawn_file_actions_addopen")
    private func LinuxOpen(actions nint, fd int32, path nint, flags int32, mode uint32) int32;
    @DllImport("libc", EntryPoint: "posix_spawn_file_actions_addclosefrom_np")
    private func LinuxCloseFrom(actions nint, first int32) int32;
    @DllImport("libc", EntryPoint: "posix_spawn_file_actions_addclose")
    private func LinuxClose(actions nint, fd int32) int32;
    @DllImport("libc", EntryPoint: "getrlimit", SetLastError: true)
    private func LinuxGetLimit(resource int32, out limits SdkLinuxFileLimit) int32;
    @DllImport("libc", EntryPoint: "gnu_get_libc_version")
    private func LinuxGlibcVersion() nint;
    @DllImport("libc", EntryPoint: "fcntl", SetLastError: true)
    private func LinuxDescriptorFlags(fd int32, command int32) int32;
    @DllImport("libc", EntryPoint: "fcntl", SetLastError: true)
    private func LinuxFcntl(fd int32, command int32, minimum int32) int32;
    @DllImport("libc", EntryPoint: "posix_spawn_file_actions_addchdir_np")
    private func LinuxChdir(actions nint, directory nint) int32;
    @DllImport("libc", EntryPoint: "posix_spawn")
    private func LinuxSpawn(out pid int32, file nint, actions nint, attrs nint, argv nint, envp nint) int32;

    @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "posix_spawnattr_init")
    private func MacAttrInit(attrs nint) int32;
    @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "posix_spawnattr_destroy")
    private func MacAttrDestroy(attrs nint) int32;
    @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "posix_spawnattr_setflags")
    private func MacAttrSetFlags(attrs nint, flags int16) int32;
    @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "posix_spawnattr_setpgroup")
    private func MacAttrSetGroup(attrs nint, group int32) int32;
    @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "posix_spawn_file_actions_init")
    private func MacActionsInit(actions nint) int32;
    @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "posix_spawn_file_actions_destroy")
    private func MacActionsDestroy(actions nint) int32;
    @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "posix_spawn_file_actions_adddup2")
    private func MacDup(actions nint, source int32, destination int32) int32;
    @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "posix_spawn_file_actions_addopen")
    private func MacOpen(actions nint, fd int32, path nint, flags int32, mode uint16) int32;
    @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "fcntl", SetLastError: true)
    private func MacFcntl(fd int32, command int32, minimum int32) int32;
    // Darwin arm64 reads variadic arguments from the stack, after the eight argument registers.
    @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "fcntl", SetLastError: true)
    private func MacFcntlArm64(fd int32, command int32, r2 nint, r3 nint, r4 nint, r5 nint, r6 nint, r7 nint, minimum nint) int32;
    @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "close")
    private func MacClose(fd int32) int32;
    @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "posix_spawn_file_actions_addchdir_np")
    private func MacChdir(actions nint, directory nint) int32;
    @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "posix_spawn")
    private func MacSpawn(out pid int32, file nint, actions nint, attrs nint, argv nint, envp nint) int32;
}

@StructLayout(LayoutKind.Sequential)
internal struct SdkLinuxFileLimit {
    internal var Current nuint
    internal var Maximum nuint
}
