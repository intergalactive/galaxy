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
    internal prop ExitCode int32? -> exitCode
    private let darwinSingleChild bool
    private let mac MacTreeTracker?
    private let members Dictionary[int32, UnixMember] = Dictionary[int32, UnixMember]()
    private let linuxUnresolved HashSet[int32] = HashSet[int32]()
    private var exitCode int32?
    private var hasLinuxChildren bool
    private var macRootReaped bool

    private init(pid int32, darwinSingleChild bool) {
        RootPid = pid
        this.darwinSingleChild = darwinSingleChild
        mac = if OperatingSystem.IsMacOS() && !darwinSingleChild {
            MacTreeTracker(pid, Environment.ProcessId, MacPids, ReadMacIdentity)
        } else { nil }
    }

    internal func ObserveIdle() {
        if mac == nil {
            ReapLinux()
        } else {
            Refresh()
        }
    }

    internal func Refresh(scanProc bool = false) {
        if darwinSingleChild {
            if !macRootReaped {
                let result = UnixSpawnNative.WaitPid(RootPid, out let status, 1)
                if result == RootPid {
                    macRootReaped = true
                    exitCode = DecodeExit(status)
                } else if result < 0 {
                    let error = Marshal.GetLastPInvokeError()
                    if error == 10 { // ECHILD: no longer waitable, so never signal the PID again.
                        macRootReaped = true
                        exitCode = -1
                    } else if error != 4 {
                        throw Win32Exception(error, "Could not reap the containment probe.")
                    }
                }
            }
            return
        }
        if let tracker = mac {
            if macRootReaped {
                return
            }
            if exitCode == nil {
                ObserveMacRoot()
            }
            tracker.Refresh(exitCode != nil)
            if exitCode != nil && tracker.Live.Count == 0 && !tracker.Unconfirmed {
                ReapMacRoot()
                macRootReaped = true
            }
            return
        }
        ReapLinux()
        linuxUnresolved.Clear()

        let queue = Queue[int32]()
        let expanded = HashSet[int32]()
        let scan = if scanProc { ScanLinuxParents() } else { nil }
        Discover(Environment.ProcessId, queue, scan)
        let stale = List[int32]()
        for entry in members {
            let current = TryReadLinuxIdentity(entry.Key, out let gone)
            if current != nil && !entry.Value.Identity.SameProcess(current) {
                stale.Add(entry.Key)
            } else if current?.Live == true {
                queue.Enqueue(entry.Key)
            } else if gone || (entry.Value.PidFd >= 0 && PidFdExited(entry.Value.PidFd)) {
                stale.Add(entry.Key)
            } else if current == nil {
                let _ = linuxUnresolved.Add(entry.Key)
            }
        }
        for pid in stale {
            members[pid].Dispose()
            let _ = members.Remove(pid)
        }
        for queue.Count != 0 {
            let pid = queue.Dequeue()
            if expanded.Add(pid) {
                Discover(pid, queue, scan)
            }
        }
    }

    private func Discover(parent int32, queue Queue[int32], scan Dictionary[int32, List[int32]]?) {
        let before = if parent == Environment.ProcessId { nil } else { ReadTrackedLinuxParent(parent, members, ReadLinuxIdentity) }
        if parent != Environment.ProcessId && before == nil {
            return
        }
        let candidates = HashSet[int32](LinuxChildren(parent))
        if scan != nil && scan.TryGetValue(parent, out let children) { candidates.UnionWith(children) }
        for pid in candidates {
            let observed = TryReadLinuxIdentity(pid, out let gone)
            if let identity = observed {
                if identity.Parent != parent || !identity.Live {
                    continue
                }

                if let original = before {
                    let current = ReadLinuxIdentity(parent)
                    if current == nil || !current.Live || !original.SameProcess(current) {
                        break
                    }
                }
                Remember(pid, identity)
                if members.ContainsKey(pid) {
                    queue.Enqueue(pid)
                }
            } else if !gone {
                let _ = linuxUnresolved.Add(pid)
            }
        }
    }

    private func ScanLinuxParents() Dictionary[int32, List[int32]] {
        let parents = Dictionary[int32, List[int32]]()
        for path in LinuxProcfs.ReadTaskDirectories("/proc") {
            let pid = Int32.Parse(path.AsSpan(6), CultureInfo.InvariantCulture)
            if pid <= 1 { continue }
            if let identity = ReadLinuxIdentity(pid) {
                if !parents.TryGetValue(identity.Parent, out var children) {
                    children = List[int32]()
                    parents.Add(identity.Parent, children)
                }
                children.Add(pid)
            }
        }
        return parents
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
        let fd = if SupportsPidFdAbi() {
            int32(UnixSpawnNative.Syscall(434, nint(pid), 0, 0, 0)) // pidfd_open
        } else { -1 }
        let current = TryReadLinuxIdentity(pid, out let gone)
        if current == nil || !observed.SameProcess(current) || current.Parent != observed.Parent ||
            current.Group != observed.Group || current.Session != observed.Session {
            if fd >= 0 {
                let _ = UnixSpawnNative.Close(fd)
            }
            if current == nil && !gone {
                let _ = linuxUnresolved.Add(pid)
            }
            return
        }
        members.Add(pid, UnixMember(observed, fd))
    }

    private func ReapLinux() {
        for {
            let child = UnixSpawnNative.WaitPid(-1, out let status, 1)
            if child > 0 {
                if members.Remove(child, out let member) {
                    member.Dispose()
                }
                if child == RootPid && exitCode == nil {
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
        if let tracker = mac {
            for pid in tracker.Live {
                let _ = result.Append(' ').Append(pid.ToString(CultureInfo.InvariantCulture))
            }
            for pid in tracker.Suspects() {
                let _ = result.Append(" ?").Append(pid.ToString(CultureInfo.InvariantCulture))
            }
        } else {
            for pid in members.Keys {
                if !linuxUnresolved.Contains(pid) {
                    let _ = result.Append(' ').Append(pid.ToString(CultureInfo.InvariantCulture))
                }
            }
            for pid in linuxUnresolved {
                let _ = result.Append(" ?").Append(pid.ToString(CultureInfo.InvariantCulture))
            }
        }
        // A procfs children read may omit a live child during concurrent exits.
        // Do not acknowledge successful cleanup until waitpid reports ECHILD.
        let _ = result.Append(if hasLinuxChildren || exitCode == nil || (mac != nil && !macRootReaped) { " +" } else { " -" })
        return result.ToString()
    }

    internal func Signal(signal int32) {
        if darwinSingleChild {
            // This process is the only waiter, and sandbox-exec prevents forks.
            if !macRootReaped { let _ = UnixSpawnNative.Kill(RootPid, signal) }
            return
        }
        if let tracker = mac {
            if !macRootReaped {
                tracker.SignalMembers(pid -> { let _ = UnixSpawnNative.Kill(pid, signal) })
                let _ = SignalChildGroup(RootPid, signal)
            }
            return
        }
        LinuxOwnedSignals.Send(members, Environment.ProcessId, RootPid, ReadLinuxIdentity,
            (fd, flags) -> SendPidFd(fd, signal, flags),
            pid -> { let _ = UnixSpawnNative.Kill(pid, signal) })
        if ReadTrackedLinuxParent(RootPid, members, ReadLinuxIdentity) != nil {
            let _ = SignalChildGroup(RootPid, signal)
        }
    }

    internal async func CleanupAsync(waitUntilGone bool = false) Task {
        let clock = Stopwatch.StartNew()
        for {
            RefreshForCleanup(waitUntilGone)
            if members.Count == 0 && linuxUnresolved.Count == 0 && !hasLinuxChildren && exitCode != nil &&
               (mac == nil || macRootReaped) {
                return
            }
            Signal(9)
            if !waitUntilGone && clock.Elapsed >= TimeSpan.FromSeconds(5) {
                throw TimeoutException("The containment supervisor could not confirm cleanup. Final snapshot: ${FormatSnapshot()}.")
            }
            await Task.Delay(10)
        }
    }

    private func RefreshForCleanup(waitUntilGone bool) {
        try {
            Refresh()
        } catch (IOException) when waitUntilGone { }
          catch (UnauthorizedAccessException) when waitUntilGone { }
          catch (Win32Exception) when waitUntilGone { }
    }

    private func ReapMacRoot() {
        for {
            let result = UnixSpawnNative.WaitPid(RootPid, out _, 1)
            if result == RootPid {
                return
            }
            if result != -1 || Marshal.GetLastPInvokeError() != 4 {
                throw IOException("Could not reap the reserved containment root.")
            }
        }
    }

    public func Dispose() {
        for member in members.Values {
            member.Dispose()
        }
    }

    shared {
        internal func CanSignalChildGroup(pid int32, childGroup int32, callerGroup int32) bool ->
            pid > 1 && childGroup == pid && callerGroup > 0 && childGroup != callerGroup

        internal func SignalChildGroup(pid int32, signal int32) bool {
            if pid <= 1 { return false }
            // Darwin getpgid can miss a zombie. The existing proc_pidinfo
            // query includes exited roots that have not yet been reaped.
            let darwin = OperatingSystem.IsMacOS()
            let macRoot = if darwin { ReadMacIdentity(pid).Identity } else { nil }
            let childGroup = if darwin { macRoot?.Group ?? -1 }
                             else { UnixSpawnNative.GetProcessGroup(pid) }
            if !CanSignalChildGroup(pid, childGroup, UnixSpawnNative.GetProcessGroup(0)) { return false }
            if UnixSpawnNative.Kill(-childGroup, signal) == 0 { return true }
            let error = Marshal.GetLastPInvokeError()
            // Darwin's POSIX kill reports EPERM for zombie-only groups.
            return error == 3 || (error == 1 && macRoot?.Live == false &&
                ConfirmMacGroupExited(childGroup, MacPids(childGroup, true), ReadMacIdentity))
        }

        internal func ConfirmMacGroupExited(group int32, members MacPidListing, read Func[int32, MacIdentityRead]) bool {
            if !members.Succeeded { return false }
            for pid in members.Pids {
                let observed = read(pid)
                if !observed.Gone && (observed.Identity?.Live != false || observed.Identity?.Group != group) {
                    return false
                }
            }
            return true
        }

        internal func ReadTrackedLinuxParent(pid int32, tracked IReadOnlyDictionary[int32, UnixMember],
                                             read Func[int32, UnixIdentity?]) UnixIdentity? {
            if tracked.TryGetValue(pid, out let member) {
                if let current = read(pid) {
                    if current.Live && member.Identity.SameProcess(current) {
                        return current
                    }
                }
            }
            return nil
        }

        internal func Start(argv List[string], env List[string], cwd string,
                            input int32, output int32, error int32, image ExecutableImage? = nil,
                            darwinSingleChild bool = false) UnixTree {
            if OperatingSystem.IsLinux() {
                let id = UnixSpawnNative.GetPid()
                try {
                    VerifyProcNamespace(id, File.ResolveLinkTarget("/proc/self", false)?.FullName,
                                        LinuxProcfs.ReadText("/proc/self/status"))
                } catch (ex IOException) {
                    throw PlatformNotSupportedException("Could not verify the procfs PID namespace.", ex)
                } catch (ex UnauthorizedAccessException) {
                    throw PlatformNotSupportedException("Could not verify the procfs PID namespace.", ex)
                }
                try {
                    if LinuxProcfs.ReadThreadChildren("/proc/$id/task/$id") == nil {
                        throw PlatformNotSupportedException("Containment requires visible procfs child lists.")
                    }
                } catch (ex IOException) {
                    throw PlatformNotSupportedException("Containment requires visible procfs child lists.", ex)
                }
                if UnixSpawnNative.Prctl(36, 1, 0, 0, 0) != 0 {
                    throw Win32Exception(Marshal.GetLastPInvokeError(), "Could not enable child subreaping.")
                }
            }
            return UnixTree(SpawnGroup(argv, env, cwd, input, output, error, image), darwinSingleChild)
        }

        internal func VerifyProcNamespace(nativePid int32, procSelf string?, status string?) {
            let pid = nativePid.ToString(CultureInfo.InvariantCulture)
            if procSelf != "/proc/$pid" || status == nil || !HasNamespacePid(status, "NStgid:", pid) ||
                !HasNamespacePid(status, "NSpid:", pid) {
                throw PlatformNotSupportedException("The procfs mount does not match the supervisor's PID namespace.")
            }
        }

        private func HasNamespacePid(status string, label string, pid string) bool {
            var found = false
            using let reader = StringReader(status)
            for {
                let line = reader.ReadLine()
                if line == nil {
                    return found
                }
                if line.StartsWith(label, StringComparison.Ordinal) {
                    let ids = line.Substring(label.Length).Split([]char{' ', '\t'}, StringSplitOptions.RemoveEmptyEntries)
                    if found || ids.Length != 1 || ids[0] != pid {
                        return false
                    }
                    found = true
                }
            }
        }

        internal func SpawnGroup(argv List[string], env List[string], cwd string,
                                 input int32, output int32, error int32, image ExecutableImage? = nil) int32 {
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
                let file = if image == nil { Marshal.ReadIntPtr(argvPtr) } else { Utf8(image.SpawnPath, allocations) }
                image?.VerifyUnchanged()
                Check(UnixSpawnNative.Spawn(out let pid, file, actions, attrs, argvPtr, envPtr))
                if pid <= 1 { throw IOException("The containment child did not report a valid PID.") }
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

        private func SupportsPidFdAbi() bool {
            let arch = RuntimeInformation.ProcessArchitecture
            return arch == Architecture.X64 || arch == Architecture.Arm64
        }

        private func SendPidFd(fd int32, signal int32, flags int32) bool {
            // pidfd_send_signal uses the same syscall number on x64 and arm64.
            if UnixSpawnNative.Syscall(424, nint(fd), nint(signal), 0, nint(flags)) == 0 {
                return true
            }
            // ESRCH settles this pinned identity. Other failures (including
            // seccomp EPERM) leave the member eligible for the safe fallback.
            return Marshal.GetLastPInvokeError() == 3
        }

        private func PidFdExited(fd int32) bool {
            var descriptor = default(LinuxPollFd)
            descriptor.Fd = fd
            descriptor.Events = 1 // POLLIN
            return UnixSpawnNative.Poll(ref descriptor, 1, 0) > 0 && (descriptor.Returned & 0x11) != 0 // POLLIN | POLLHUP
        }

        private func LinuxChildren(parent int32) List[int32] {
            let result = List[int32]()
            for thread in LinuxProcfs.ReadTaskDirectories("/proc/$parent/task") {
                if let children = LinuxProcfs.ReadThreadChildren(thread) {
                    for item in children.Split(' ', StringSplitOptions.RemoveEmptyEntries) {
                        if Int32.TryParse(item, out let pid) {
                            result.Add(pid)
                        }
                    }
                }
            }
            return result
        }

        private func MacPids(parentOrGroup int32, group bool) MacPidListing {
            var slots = 32
            for {
                let buffer = Marshal.AllocHGlobal(slots * 4)
                try {
                    let written = if group {
                        UnixSpawnNative.MacListPids(2, uint32(parentOrGroup), buffer, slots * 4)
                    } else {
                        UnixSpawnNative.MacListChildren(parentOrGroup, buffer, slots * 4)
                    }
                    if written < 0 || (written == 0 && Marshal.GetLastPInvokeError() != 0) {
                        return MacPidListing(false, Array.Empty[int32]())
                    }
                    let count = if group { written / 4 } else { written }
                    if count < slots {
                        let result = List[int32]()
                        for i in 0 ... Math.Max(0, count) {
                            result.Add(Marshal.ReadInt32(buffer, i * 4))
                        }
                        return MacPidListing(true, result)
                    }
                } finally {
                    Marshal.FreeHGlobal(buffer)
                }
                slots *= 2
            }
        }

        internal func ReadLinuxIdentity(pid int32) UnixIdentity? -> TryReadLinuxIdentity(pid, out _)

        private func TryReadLinuxIdentity(pid int32, out gone bool) UnixIdentity? {
            gone = false
            try {
                let stat = LinuxProcfs.ReadText("/proc/$pid/stat")
                if stat == nil {
                    gone = true
                    return nil
                }
                let fields = stat.Substring(stat.LastIndexOf(')') + 2).Split(' ')
                if fields.Length <= 19 { return nil }
                // State is for the leader; num_threads describes the whole
                // group even when the leader called pthread_exit.
                let live = (fields[0] != "Z" && fields[0] != "X") ||
                    Int32.Parse(fields[17], CultureInfo.InvariantCulture) > 1
                return UnixIdentity(
                    Int64.Parse(fields[19], CultureInfo.InvariantCulture), 0,
                    Int32.Parse(fields[1], CultureInfo.InvariantCulture),
                    Int32.Parse(fields[2], CultureInfo.InvariantCulture),
                    Int32.Parse(fields[3], CultureInfo.InvariantCulture),
                    live)
            } catch (IOException) {
                // Unreadable identities still block cleanup, unlike vanished entries.
                return nil
            } catch (UnauthorizedAccessException) {
                return nil
            } catch (FormatException) {
                return nil
            } catch (OverflowException) {
                return nil
            }
        }

        internal func ReadMacIdentity(pid int32) MacIdentityRead {
            let size = 136
            let buffer = Marshal.AllocHGlobal(size)
            try {
                if UnixSpawnNative.MacPidInfo(pid, 3, 1, buffer, size) != size {
                    return MacIdentityRead(nil, Marshal.GetLastPInvokeError() == 3)
                }
                return MacIdentityRead(UnixIdentity(Marshal.ReadInt64(buffer, 120), Marshal.ReadInt64(buffer, 128),
                                    Marshal.ReadInt32(buffer, 16), Marshal.ReadInt32(buffer, 100),
                                    0, Marshal.ReadInt32(buffer, 4) != 5), false)
            } finally {
                Marshal.FreeHGlobal(buffer)
            }
        }
    }
}

@StructLayout(LayoutKind.Sequential)
internal struct LinuxPollFd {
    public var Fd int32
    public var Events int16
    public var Returned int16
}

internal shared class LinuxOwnedSignals {
    internal func Send(members IReadOnlyDictionary[int32, UnixMember], supervisor int32, root int32,
                       read Func[int32, UnixIdentity?], sendPidFd Func[int32, int32, bool], sendPid Action[int32]) {
        let order = TreeSignalOrder.DescendantsFirst(members.Keys, pid -> members[pid].Identity.Parent, root)
        for pid in order {
            if pid <= 1 || pid == supervisor { continue }
            let member = members[pid]
            // Linux >= 6.9 can target an owned group through its leader's pidfd.
            if member.PidFd >= 0 {
                if let current = read(pid) {
                    if current.Group == pid && (current.Session == root || current.Session == pid) {
                        let _ = sendPidFd(member.PidFd, 4)
                    }
                }
            }
            if member.PidFd >= 0 && sendPidFd(member.PidFd, 0) {
                continue
            }
            if let current = read(pid) {
                // Our serialized reaper has not reaped a direct child that is
                // still listed, so its numeric PID cannot be reused here.
                if current.Parent == supervisor && current.Live && member.Identity.SameProcess(current) {
                    sendPid(pid)
                }
            }
        }
    }
}

internal shared class TreeSignalOrder {
    internal func DescendantsFirst(pids IEnumerable[int32], parent Func[int32, int32], root int32) List[int32] {
        let result = List[int32](pids)
        let members = HashSet[int32](result)
        let depth = Dictionary[int32, int32]()
        for pid in result {
            if depth.ContainsKey(pid) { continue }
            var current = pid
            let path = List[int32]()
            let visited = HashSet[int32]()
            while members.Contains(current) && !depth.ContainsKey(current) && visited.Add(current) {
                path.Add(current)
                current = parent(current)
            }
            var count = if depth.TryGetValue(current, out let known) { known } else { 0 }
            var index = path.Count - 1
            while index >= 0 {
                count++
                depth[path[index]] = count
                index--
            }
        }
        depth[root] = 0
        result.Sort((left, right) -> depth[right].CompareTo(depth[left]))
        return result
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

    internal func StartToken() (int64, int64) {
        return (secondsOrTicks, micros)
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
