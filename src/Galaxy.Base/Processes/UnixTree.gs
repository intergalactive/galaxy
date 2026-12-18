package Galaxy.Base.Processes

import System
import System.Collections.Generic
import System.ComponentModel
import System.Diagnostics
import System.Globalization
import System.IO
import System.Runtime.InteropServices
import System.Text
import System.Threading.Tasks

// This runs in a dedicated executable instance, never in the caller's process.
// In particular, reaping descendants cannot consume another library's child exit.
internal class UnixTree : IDisposable {
    internal let RootPid int32
    private let linux bool = OperatingSystem.IsLinux()
    private let members Dictionary[int32, UnixMember] = Dictionary[int32, UnixMember]()
    private var exitCode int32?
    private var hasLinuxChildren bool

    private init(pid int32) {
        RootPid = pid
    }

    internal func Refresh() {
        if linux {
            ReapLinux()
        } else if exitCode == nil {
            ObserveMacRoot()
        }

        let queue = Queue[int32]()
        let expanded = HashSet[int32]()
        if linux {
            Discover(Environment.ProcessId, queue)
        } else {
            // The unreaped root reserves the initial group ID even on early exit.
            for pid in MacPids(RootPid, true) {
                if let identity = ReadIdentity(pid) {
                    if identity.Group == RootPid {
                        Remember(pid, identity)
                    }
                }
            }
        }

        let stale = List[int32]()
        for entry in members {
            let current = ReadIdentity(entry.Key)
            if current == nil || !entry.Value.Identity.SameProcess(current) || !current.Live {
                stale.Add(entry.Key)
            } else {
                queue.Enqueue(entry.Key)
            }
        }
        for pid in stale {
            members[pid].Dispose()
            let _ = members.Remove(pid)
        }
        for queue.Count != 0 {
            let pid = queue.Dequeue()
            if expanded.Add(pid) {
                Discover(pid, queue)
            }
        }
    }

    private func Discover(parent int32, queue Queue[int32]) {
        let before = if parent == Environment.ProcessId { nil } else { ReadIdentity(parent) }
        if parent != Environment.ProcessId && (before == nil || !members[parent].Identity.SameProcess(before)) {
            return
        }
        let children = if linux { LinuxChildren(parent) } else { MacPids(parent, false) }
        for pid in children {
            if let identity = ReadIdentity(pid) {
                if identity.Parent != parent || !identity.Live {
                    continue
                }
                if let original = before {
                    let current = ReadIdentity(parent)
                    if current == nil || !original.SameProcess(current) {
                        break
                    }
                }
                Remember(pid, identity)
                if members.ContainsKey(pid) {
                    queue.Enqueue(pid)
                }
            }
        }
    }

    private func Remember(pid int32, observed UnixIdentity) {
        if !observed.Live || pid <= 1 || pid == Environment.ProcessId {
            return
        }
        if members.TryGetValue(pid, out let old) {
            if old.Identity.SameProcess(observed) {
                return
            }
            old.Dispose()
            let _ = members.Remove(pid)
        }
        let fd = if linux && SupportsPidFdAbi() {
            int32(UnixSpawnNative.Syscall(434, nint(pid), 0, 0, 0)) // pidfd_open
        } else { -1 }
        let current = ReadIdentity(pid)
        if current == nil || !observed.SameProcess(current) || current.Parent != observed.Parent ||
            current.Group != observed.Group || current.Session != observed.Session {
            if fd >= 0 {
                let _ = UnixSpawnNative.Close(fd)
            }
            return
        }
        members.Add(pid, UnixMember(observed, fd))
    }

    private func ReapLinux() {
        for {
            let child = UnixSpawnNative.WaitPid(-1, out let status, 1)
            if child > 0 {
                if child == RootPid {
                    exitCode = DecodeExit(status)
                }
                continue
            }
            let error = Marshal.GetLastPInvokeError()
            if child == -1 && error == 4 {
                continue
            }
            if child == -1 && error != 10 {
                throw Win32Exception(error, "Could not reap containment children.")
            }
            hasLinuxChildren = child == 0
            return
        }
    }

    private func ObserveMacRoot() {
        let info = Marshal.AllocHGlobal(256)
        try {
            Marshal.WriteInt32(info, 0, 0)
            // Darwin: P_PID = 1; WEXITED | WNOHANG | WNOWAIT = 0x25.
            if UnixSpawnNative.MacWaitId(1, uint32(RootPid), info, 0x25) != 0 {
                let error = Marshal.GetLastPInvokeError()
                if error != 4 {
                    throw Win32Exception(error, "Could not observe the containment root.")
                }
            } else if Marshal.ReadInt32(info, 0) != 0 {
                let status = Marshal.ReadInt32(info, 20)
                exitCode = if Marshal.ReadInt32(info, 8) == 1 { status } else { 128 + status }
            }
        } finally {
            Marshal.FreeHGlobal(info)
        }
    }

    internal func FormatSnapshot() string {
        let result = StringBuilder()
        if let status = exitCode {
            let _ = result.Append(status.ToString(CultureInfo.InvariantCulture))
        } else {
            let _ = result.Append('-')
        }
        for pid in members.Keys {
            let _ = result.Append(' ').Append(pid.ToString(CultureInfo.InvariantCulture))
        }
        // A procfs children read may omit a live child during concurrent exits.
        // Do not acknowledge successful cleanup until waitpid reports ECHILD.
        let _ = result.Append(if hasLinuxChildren || exitCode == nil { " +" } else { " -" })
        return result.ToString()
    }

    internal func Signal(signal int32) {
        if !linux {
            CheckSignal(UnixSpawnNative.Kill(-RootPid, signal))
        } else {
            // Group signaling is atomic with PID identity on Linux >= 6.9.
            // Only signal groups inside the private session or their own session.
            for entry in members {
                if entry.Value.PidFd >= 0 {
                    if let current = ReadIdentity(entry.Key) {
                        if current.Group == entry.Key &&
                            (current.Session == RootPid || current.Session == entry.Key) {
                            let _ = SendPidFd(entry.Value.PidFd, signal, 4)
                        }
                    }
                }
            }
        }
        for entry in members {
            let pid = entry.Key
            let member = entry.Value
            if member.PidFd >= 0 && SendPidFd(member.PidFd, signal, 0) {
                continue
            }
            if let current = ReadIdentity(pid) {
                if member.Identity.SameProcess(current) && current.Live {
                    // Without a pidfd, only the supervisor's own unreaped Linux
                    // children have reserved numeric IDs. Their children will
                    // be adopted after the parent dies.
                    if !linux || current.Parent == Environment.ProcessId {
                        CheckSignal(UnixSpawnNative.Kill(pid, signal))
                    }
                }
            }
        }
    }

    internal async func CleanupAsync() Task {
        let clock = Stopwatch.StartNew()
        for {
            Refresh()
            if members.Count == 0 && !hasLinuxChildren && exitCode != nil {
                if !linux {
                    let _ = UnixSpawnNative.WaitPid(RootPid, out _, 1)
                }
                return
            }
            Signal(9)
            if clock.Elapsed >= TimeSpan.FromSeconds(5) {
                throw TimeoutException("The containment supervisor could not confirm cleanup.")
            }
            await Task.Delay(10)
        }
    }

    public func Dispose() {
        for member in members.Values {
            member.Dispose()
        }
    }

    shared {
        internal func Start(argv List[string], env List[string], cwd string,
                            input int32, output int32, error int32) UnixTree {
            if OperatingSystem.IsLinux() {
                let id = Environment.ProcessId
                if !File.Exists("/proc/$id/task/$id/children") {
                    throw PlatformNotSupportedException("Containment requires visible procfs child lists.")
                }
                CheckSignal(UnixSpawnNative.Prctl(36, 1, 0, 0, 0))
            }
            return UnixTree(Spawn(argv, env, cwd, input, output, error))
        }

        private func Spawn(argv List[string], env List[string], cwd string,
                           input int32, output int32, error int32) int32 {
            let allocations = List[nint]()
            let attrs = Marshal.AllocHGlobal(512)
            let actions = Marshal.AllocHGlobal(512)
            var attrReady = false
            var actionsReady = false
            try {
                Check(UnixSpawnNative.AttrInit(attrs))
                attrReady = true
                Check(UnixSpawnNative.ActionsInit(actions))
                actionsReady = true
                // SETSID also makes the child a group leader. This is stronger
                // than SETPGROUP: siblings cannot join across sessions.
                let flags = if OperatingSystem.IsLinux() { 0x80 } else { 0x4400 }
                Check(UnixSpawnNative.AttrFlags(attrs, int16(flags)))
                Check(UnixSpawnNative.AddDup2(actions, input, 0))
                Check(UnixSpawnNative.AddDup2(actions, output, 1))
                Check(UnixSpawnNative.AddDup2(actions, error, 2))
                if cwd.Length != 0 {
                    Check(UnixSpawnNative.AddChdir(actions, Utf8(cwd, allocations)))
                }
                let argvPtr = Vector(argv, allocations)
                let envPtr = Vector(env, allocations)
                Check(UnixSpawnNative.Spawn(out let pid, Marshal.ReadIntPtr(argvPtr), actions, attrs, argvPtr, envPtr))
                return pid
            } finally {
                if actionsReady {
                    let _ = UnixSpawnNative.ActionsDestroy(actions)
                }
                if attrReady {
                    let _ = UnixSpawnNative.AttrDestroy(attrs)
                }
                Marshal.FreeHGlobal(attrs)
                Marshal.FreeHGlobal(actions)
                for pointer in allocations {
                    Marshal.FreeCoTaskMem(pointer)
                }
            }
        }

        private func Utf8(value string, allocations List[nint]) nint {
            if value.Contains('\0') {
                throw ArgumentException("Process launch strings cannot contain NUL.")
            }
            let ptr = Marshal.StringToCoTaskMemUTF8(value)
            allocations.Add(ptr)
            return ptr
        }

        private func Vector(values List[string], allocations List[nint]) nint {
            let ptr = Marshal.AllocCoTaskMem((values.Count + 1) * IntPtr.Size)
            allocations.Add(ptr)
            for i in 0 ... values.Count {
                Marshal.WriteIntPtr(ptr, i * IntPtr.Size, Utf8(values[i], allocations))
            }
            Marshal.WriteIntPtr(ptr, values.Count * IntPtr.Size, 0)
            return ptr
        }

        private func DecodeExit(status int32) int32 {
            return if (status & 127) == 0 { (status >> 8) & 255 } else { 128 + (status & 127) }
        }

        private func Check(error int32) {
            if error != 0 {
                throw Win32Exception(error, "Could not start the containment root.")
            }
        }

        private func CheckSignal(result int32) {
            if result != 0 {
                let error = Marshal.GetLastPInvokeError()
                if error != 3 {
                    throw Win32Exception(error, "Could not signal an owned process.")
                }
            }
        }

        private func SupportsPidFdAbi() bool {
            let arch = RuntimeInformation.ProcessArchitecture
            return arch == Architecture.X64 || arch == Architecture.Arm64
        }

        private func SendPidFd(fd int32, signal int32, flags int32) bool {
            // pidfd_send_signal uses the same syscall number on x64 and arm64.
            if UnixSpawnNative.Syscall(424, nint(fd), nint(signal), 0, nint(flags)) == 0 {
                return true
            }
            let error = Marshal.GetLastPInvokeError()
            if error == 3 {
                return true
            }
            if error == 22 || error == 38 {
                return false
            }
            throw Win32Exception(error, "Could not signal an owned pidfd.")
        }

        private func LinuxChildren(parent int32) List[int32] {
            let result = List[int32]()
            try {
                for thread in Directory.EnumerateDirectories("/proc/$parent/task") {
                    try {
                        for item in File.ReadAllText("$thread/children").Split(' ', StringSplitOptions.RemoveEmptyEntries) {
                            if Int32.TryParse(item, out let pid) {
                                result.Add(pid)
                            }
                        }
                    } catch (IOException) { }
                }
            } catch (DirectoryNotFoundException) { }
            return result
        }

        private func MacPids(parentOrGroup int32, group bool) List[int32] {
            var slots = 32
            for {
                let buffer = Marshal.AllocHGlobal(slots * 4)
                try {
                    let count = if group {
                        UnixSpawnNative.MacListPids(2, uint32(parentOrGroup), buffer, slots * 4) / 4
                    } else {
                        UnixSpawnNative.MacListChildren(parentOrGroup, buffer, slots * 4)
                    }
                    if count < slots {
                        let result = List[int32]()
                        for i in 0 ... Math.Max(0, count) {
                            result.Add(Marshal.ReadInt32(buffer, i * 4))
                        }
                        return result
                    }
                } finally {
                    Marshal.FreeHGlobal(buffer)
                }
                slots *= 2
            }
        }

        private func ReadIdentity(pid int32) UnixIdentity? {
            if OperatingSystem.IsLinux() {
                try {
                    let stat = File.ReadAllText("/proc/$pid/stat")
                    let fields = stat.Substring(stat.LastIndexOf(')') + 2).Split(' ')
                    return UnixIdentity(
                        Int64.Parse(fields[19], CultureInfo.InvariantCulture), 0,
                        Int32.Parse(fields[1], CultureInfo.InvariantCulture),
                        Int32.Parse(fields[2], CultureInfo.InvariantCulture),
                        Int32.Parse(fields[3], CultureInfo.InvariantCulture),
                        fields[0] != "Z" && fields[0] != "X")
                } catch (IOException) {
                    return nil
                }
            }
            let size = 136
            let buffer = Marshal.AllocHGlobal(size)
            try {
                if UnixSpawnNative.MacPidInfo(pid, 3, 1, buffer, size) != size {
                    return nil
                }
                return UnixIdentity(Marshal.ReadInt64(buffer, 120), Marshal.ReadInt64(buffer, 128),
                                    Marshal.ReadInt32(buffer, 16), Marshal.ReadInt32(buffer, 100),
                                    0, Marshal.ReadInt32(buffer, 4) != 5)
            } finally {
                Marshal.FreeHGlobal(buffer)
            }
        }
    }
}

internal class UnixIdentity {
    private let secondsOrTicks int64
    private let micros int64
    internal let Parent int32
    internal let Group int32
    internal let Session int32
    internal let Live bool

    internal init(secondsOrTicks int64, micros int64, parent int32, group int32, session int32, live bool) {
        this.secondsOrTicks = secondsOrTicks
        this.micros = micros
        Parent = parent
        Group = group
        Session = session
        Live = live
    }

    internal func SameProcess(other UnixIdentity) bool {
        return secondsOrTicks == other.secondsOrTicks && micros == other.micros
    }
}

internal class UnixMember : IDisposable {
    internal let Identity UnixIdentity
    internal let PidFd int32

    internal init(identity UnixIdentity, fd int32) {
        Identity = identity
        PidFd = fd
    }

    public func Dispose() {
        if PidFd >= 0 {
            let _ = UnixSpawnNative.Close(PidFd)
        }
    }
}
