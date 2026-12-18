package Spike.S3.UnixPty

import System
import System.Runtime.InteropServices

@StructLayout(LayoutKind.Sequential)
public struct UnixWinSize {
    public var Rows uint16
    public var Cols uint16
    public var XPixel uint16
    public var YPixel uint16
}

@StructLayout(LayoutKind.Sequential)
internal struct UnixPollFd {
    public var Fd int32
    public var Events int16
    public var Revents int16
}

public shared class UnixPtyNative {
    public const OReadOnly int32 = 0
    public const OReadWrite int32 = 2
    public const LinuxONoCtty int32 = 0x100
    public const DarwinONoCtty int32 = 0x20000
    public const LinuxOCloExec int32 = 0x80000
    public const DarwinOCloExec int32 = 0x01000000

    public const FGetFd int32 = 1
    public const FSetFd int32 = 2
    public const FdCloExec int32 = 1

    // Exact kernel ioctl request numbers verified against Linux asm-generic/ioctls.h and Darwin sys/ttycom.h.
    public let LinuxTiocGWinsz nuint = nuint(0x5413)
    public let LinuxTiocSWinsz nuint = nuint(0x5414)
    public let DarwinTiocGWinsz nuint = nuint(0x40087468)
    // ioctl takes an unsigned long; an int32 literal sign-extends the high IOC_IN bit.
    public let DarwinTiocSWinsz nuint = nuint(0x80087467L)

    public const SigInt int32 = 2
    public const SigKill int32 = 9
    public const SigTerm int32 = 15

    public const Esrch int32 = 3
    internal const ENoEnt int32 = 2
    public const EIntr int32 = 4
    public const EIo int32 = 5
    public const EChild int32 = 10
    public const LinuxEAgain int32 = 11
    public const DarwinEAgain int32 = 35

    public const WNoHang int32 = 1
    public const WUntraced int32 = 2
    public const PPid int32 = 1
    public const WExited int32 = 4
    public const LinuxWNoWait int32 = 0x01000000
    public const DarwinWNoWait int32 = 0x00000020

    public const PollIn int16 = int16(0x0001)
    public const PollOut int16 = int16(0x0004)
    public const PollErr int16 = int16(0x0008)
    public const PollHup int16 = int16(0x0010)
    public const PollNval int16 = int16(0x0020)

    public const LinuxPrGetChildSubreaper int32 = 37

    public const LinuxPosixSpawnSetSid int16 = int16(0x0080)
    public const DarwinPosixSpawnSetSid int16 = int16(0x0400)
    public const DarwinPosixSpawnCloExecDefault int16 = int16(0x4000)

    private let ptsnameLock object = Object()

    public func GetONoCtty() int32 -> if OperatingSystem.IsMacOS() { DarwinONoCtty } else { LinuxONoCtty }
    public func GetOCloExec() int32 -> if OperatingSystem.IsMacOS() { DarwinOCloExec } else { LinuxOCloExec }
    public func GetTiocSWinsz() nuint -> if OperatingSystem.IsMacOS() { DarwinTiocSWinsz } else { LinuxTiocSWinsz }
    public func GetTiocGWinsz() nuint -> if OperatingSystem.IsMacOS() { DarwinTiocGWinsz } else { LinuxTiocGWinsz }
    public func GetEAgain() int32 -> if OperatingSystem.IsMacOS() { DarwinEAgain } else { LinuxEAgain }
    public func GetWNoWait() int32 -> if OperatingSystem.IsMacOS() { DarwinWNoWait } else { LinuxWNoWait }

    public func PosixOpenPt(flags int32) int32 {
        if OperatingSystem.IsMacOS() {
            return DarwinPtyNative.PosixOpenPt(flags)
        }
        return LinuxPtyNative.PosixOpenPt(flags)
    }

    public func GrantPt(fd int32) int32 {
        if OperatingSystem.IsMacOS() {
            return DarwinPtyNative.GrantPt(fd)
        }
        return LinuxPtyNative.GrantPt(fd)
    }

    public func UnlockPt(fd int32) int32 {
        if OperatingSystem.IsMacOS() {
            return DarwinPtyNative.UnlockPt(fd)
        }
        return LinuxPtyNative.UnlockPt(fd)
    }

    public func GetSlavePath(masterFd int32) string {
        if OperatingSystem.IsMacOS() {
            lock ptsnameLock {
                let ptr = DarwinPtyNative.PtsName(masterFd)
                if ptr == IntPtr.Zero {
                    let err = Marshal.GetLastPInvokeError()
                    throw InvalidOperationException("ptsname($masterFd) failed with errno $err.")
                }
                let path = Marshal.PtrToStringUTF8(ptr)
                if path == nil || path.Length == 0 {
                    throw InvalidOperationException("ptsname($masterFd) returned an empty path.")
                }
                return path
            }
        }

        let bufSize = 256
        let buf = Marshal.AllocHGlobal(bufSize)
        try {
            let rc = LinuxPtyNative.PtsNameR(masterFd, buf, nuint(bufSize))
            if rc != 0 {
                let err = Marshal.GetLastPInvokeError()
                let effective = if err != 0 { err } else { rc }
                throw InvalidOperationException("ptsname_r($masterFd) failed with errno $effective.")
            }
            let path = Marshal.PtrToStringUTF8(buf)
            if path == nil || path.Length == 0 {
                throw InvalidOperationException("ptsname_r($masterFd) returned an empty path.")
            }
            return path
        } finally {
            Marshal.FreeHGlobal(buf)
        }
    }

    public func IoctlWinSize(fd int32, request nuint, ref ws UnixWinSize) int32 {
        let buf = Marshal.AllocHGlobal(8)
        try {
            Marshal.WriteInt16(buf, 0, int16(ws.Rows))
            Marshal.WriteInt16(buf, 2, int16(ws.Cols))
            Marshal.WriteInt16(buf, 4, int16(ws.XPixel))
            Marshal.WriteInt16(buf, 6, int16(ws.YPixel))
            let rc = IoctlPtr(fd, request, buf)
            if rc == 0 {
                ws.Rows = uint16(Marshal.ReadInt16(buf, 0))
                ws.Cols = uint16(Marshal.ReadInt16(buf, 2))
                ws.XPixel = uint16(Marshal.ReadInt16(buf, 4))
                ws.YPixel = uint16(Marshal.ReadInt16(buf, 6))
            }
            return rc
        } finally {
            Marshal.FreeHGlobal(buf)
        }
    }

    public func IoctlPtr(fd int32, request nuint, arg nint) int32 {
        if OperatingSystem.IsMacOS() {
            if RuntimeInformation.ProcessArchitecture == Architecture.Arm64 {
                return DarwinPtyNative.IoctlArm64(
                    fd,
                    request,
                    IntPtr.Zero,
                    IntPtr.Zero,
                    IntPtr.Zero,
                    IntPtr.Zero,
                    IntPtr.Zero,
                    IntPtr.Zero,
                    arg
                )
            }
            return DarwinPtyNative.IoctlX64(fd, request, arg)
        }
        return LinuxPtyNative.Ioctl(fd, request, arg)
    }

    public func GetFdFlags(fd int32) int32 {
        if OperatingSystem.IsMacOS() {
            if RuntimeInformation.ProcessArchitecture == Architecture.Arm64 {
                return DarwinPtyNative.FcntlArm64(
                    fd,
                    FGetFd,
                    IntPtr.Zero,
                    IntPtr.Zero,
                    IntPtr.Zero,
                    IntPtr.Zero,
                    IntPtr.Zero,
                    IntPtr.Zero,
                    IntPtr.Zero
                )
            }
            return DarwinPtyNative.FcntlX64(fd, FGetFd, 0)
        }
        return LinuxPtyNative.Fcntl(fd, FGetFd, 0)
    }

    public func SetFdCloExec(fd int32) int32 {
        if OperatingSystem.IsMacOS() {
            if RuntimeInformation.ProcessArchitecture == Architecture.Arm64 {
                return DarwinPtyNative.FcntlArm64(
                    fd,
                    FSetFd,
                    IntPtr.Zero,
                    IntPtr.Zero,
                    IntPtr.Zero,
                    IntPtr.Zero,
                    IntPtr.Zero,
                    IntPtr.Zero,
                    nint(FdCloExec)
                )
            }
            return DarwinPtyNative.FcntlX64(fd, FSetFd, FdCloExec)
        }
        return LinuxPtyNative.Fcntl(fd, FSetFd, FdCloExec)
    }

    public func OpenPath(path string, flags int32) int32 {
        let pathPtr = Marshal.StringToCoTaskMemUTF8(path)
        try {
            if OperatingSystem.IsMacOS() {
                if RuntimeInformation.ProcessArchitecture == Architecture.Arm64 {
                    return DarwinPtyNative.OpenArm64(
                        pathPtr,
                        flags,
                        IntPtr.Zero,
                        IntPtr.Zero,
                        IntPtr.Zero,
                        IntPtr.Zero,
                        IntPtr.Zero,
                        IntPtr.Zero,
                        IntPtr.Zero
                    )
                }
                return DarwinPtyNative.OpenX64(pathPtr, flags, 0U)
            }
            return LinuxPtyNative.Open(pathPtr, flags, 0U)
        } finally {
            Marshal.FreeCoTaskMem(pathPtr)
        }
    }

    public func Read(fd int32, buf nint, count nuint) nint {
        if OperatingSystem.IsMacOS() {
            return DarwinPtyNative.Read(fd, buf, count)
        }
        return LinuxPtyNative.Read(fd, buf, count)
    }

    public func Write(fd int32, buf nint, count nuint) nint {
        if OperatingSystem.IsMacOS() {
            return DarwinPtyNative.Write(fd, buf, count)
        }
        return LinuxPtyNative.Write(fd, buf, count)
    }

    public func Close(fd int32) int32 {
        if OperatingSystem.IsMacOS() {
            return DarwinPtyNative.Close(fd)
        }
        return LinuxPtyNative.Close(fd)
    }

    internal func Poll(ref fds UnixPollFd, nfds nuint, timeoutMs int32) int32 {
        if OperatingSystem.IsMacOS() {
            return DarwinPtyNative.Poll(ref fds, uint32(nfds), timeoutMs)
        }
        return LinuxPtyNative.Poll(ref fds, nfds, timeoutMs)
    }

    public func Kill(pid int32, sig int32) int32 {
        if OperatingSystem.IsMacOS() {
            return DarwinPtyNative.Kill(pid, sig)
        }
        return LinuxPtyNative.Kill(pid, sig)
    }

    public func WaitPid(pid int32, out status int32, options int32) int32 {
        if OperatingSystem.IsMacOS() {
            return DarwinPtyNative.WaitPid(pid, out status, options)
        }
        return LinuxPtyNative.WaitPid(pid, out status, options)
    }

    public func WaitId(idType int32, id uint32, info nint, options int32) int32 {
        if OperatingSystem.IsMacOS() {
            return DarwinPtyNative.WaitId(idType, id, info, options)
        }
        return LinuxPtyNative.WaitId(idType, id, info, options)
    }

    public func TryGetLinuxChildSubreaper(out enabled bool) bool {
        enabled = false
        if !OperatingSystem.IsLinux() {
            return false
        }
        let buf = Marshal.AllocHGlobal(4)
        try {
            Marshal.WriteInt32(buf, 0)
            let rc = LinuxPtyNative.Prctl(LinuxPrGetChildSubreaper, nuint(buf), nuint(0), nuint(0), nuint(0))
            if rc != 0 {
                return false
            }
            enabled = Marshal.ReadInt32(buf) != 0
            return true
        } finally {
            Marshal.FreeHGlobal(buf)
        }
    }

    public func TryGetDarwinProcInfo(
        pid int32,
        out ppid int32,
        out pgid int32,
        out isZombie bool,
        out startSec uint64,
        out startUsec uint64
    ) bool {
        ppid = -1
        pgid = -1
        isZombie = false
        startSec = uint64(0)
        startUsec = uint64(0)
        if !OperatingSystem.IsMacOS() || pid <= 1 {
            return false
        }
        let rc = S3PtyShimNative.DarwinProcInfo(
            pid,
            out ppid,
            out pgid,
            out let z,
            out startSec,
            out startUsec
        )
        if rc != 0 {
            return false
        }
        isZombie = z != 0
        return true
    }

    internal const DarwinAllPids int32 = 0
    internal const DarwinPpidOnly int32 = 1
    internal const DarwinPgrpOnly int32 = 2

    @LibraryImport("/usr/lib/libSystem.B.dylib", EntryPoint: "getsid", SetLastError: true)
    internal func DarwinGetSessionId(pid int32) int32;

    internal func TryListDarwinPids(mode int32, filterId int32, out pids []int32) bool {
        pids = Array.Empty[int32]()
        if !OperatingSystem.IsMacOS() {
            return false
        }
        let estimated = S3PtyShimNative.DarwinListPids(mode, filterId, IntPtr.Zero, 0)
        if estimated < 0 {
            return false
        }
        var capacity = Math.Max(64, estimated + 64)
        let maxCapacity = 131072
        while capacity <= maxCapacity {
            let buf = Marshal.AllocHGlobal(capacity * 4)
            try {
                let count = S3PtyShimNative.DarwinListPids(mode, filterId, buf, capacity)
                if count < 0 {
                    return false
                }
                if count < capacity {
                    pids = [count]int32
                    for i in 0 ... count {
                        pids[i] = Marshal.ReadInt32(buf, i * 4)
                    }
                    return true
                }
            } finally {
                Marshal.FreeHGlobal(buf)
            }
            if capacity == maxCapacity {
                break
            }
            capacity = Math.Min(maxCapacity, capacity * 2)
        }
        return false
    }

    public func ResolveRealPath(path string) string {
        let resolvedPtr = if OperatingSystem.IsMacOS() {
            DarwinPtyNative.RealPath(path, IntPtr.Zero)
        } else {
            LinuxPtyNative.RealPath(path, IntPtr.Zero)
        }
        if resolvedPtr == IntPtr.Zero {
            return path
        }
        try {
            return Marshal.PtrToStringUTF8(resolvedPtr) ?? path
        } finally {
            if OperatingSystem.IsMacOS() {
                DarwinPtyNative.Free(resolvedPtr)
            } else {
                LinuxPtyNative.Free(resolvedPtr)
            }
        }
    }

    internal func SpawnInPty(
        execPath nint,
        argv nint,
        envp nint,
        cwd nint,
        slavePath nint,
        masterFd int32,
        keepAliveSlaveFd int32,
        acquireControllingTerminal bool,
        oomScoreAdj int32,
        applyOomScoreAdj bool,
        abortBeforePidTransfer bool,
        out pid int32,
        out supervisorPid int32,
        out supervisorChannel int32,
        out rootPidFd int32
    ) int32 {
        return S3PtyShimNative.Spawn(
            execPath,
            argv,
            envp,
            cwd,
            slavePath,
            masterFd,
            keepAliveSlaveFd,
            if acquireControllingTerminal { 1 } else { 0 },
            oomScoreAdj,
            if applyOomScoreAdj { 1 } else { 0 },
            if abortBeforePidTransfer { 1 } else { 0 },
            out pid,
            out supervisorPid,
            out supervisorChannel,
            out rootPidFd
        )
    }

    public func FileActionsInit(actions nint) int32 -> if OperatingSystem.IsMacOS() { DarwinPtyNative.FileActionsInit(actions) } else { LinuxPtyNative.FileActionsInit(actions) }
    public func FileActionsDestroy(actions nint) int32 -> if OperatingSystem.IsMacOS() { DarwinPtyNative.FileActionsDestroy(actions) } else { LinuxPtyNative.FileActionsDestroy(actions) }
    public func FileActionsAddOpen(actions nint, fd int32, path nint, oflag int32, mode uint32) int32 -> if OperatingSystem.IsMacOS() { DarwinPtyNative.FileActionsAddOpen(actions, fd, path, oflag, mode) } else { LinuxPtyNative.FileActionsAddOpen(actions, fd, path, oflag, mode) }
    public func FileActionsAddDup2(actions nint, fd int32, newFd int32) int32 -> if OperatingSystem.IsMacOS() { DarwinPtyNative.FileActionsAddDup2(actions, fd, newFd) } else { LinuxPtyNative.FileActionsAddDup2(actions, fd, newFd) }
    public func SpawnAttrInit(attr nint) int32 -> if OperatingSystem.IsMacOS() { DarwinPtyNative.SpawnAttrInit(attr) } else { LinuxPtyNative.SpawnAttrInit(attr) }
    public func SpawnAttrDestroy(attr nint) int32 -> if OperatingSystem.IsMacOS() { DarwinPtyNative.SpawnAttrDestroy(attr) } else { LinuxPtyNative.SpawnAttrDestroy(attr) }
    public func SpawnAttrSetFlags(attr nint, flags int16) int32 -> if OperatingSystem.IsMacOS() { DarwinPtyNative.SpawnAttrSetFlags(attr, flags) } else { LinuxPtyNative.SpawnAttrSetFlags(attr, flags) }
    public func PosixSpawn(out pid int32, path nint, actions nint, attr nint, argv nint, envp nint) int32 -> if OperatingSystem.IsMacOS() { DarwinPtyNative.PosixSpawn(out pid, path, actions, attr, argv, envp) } else { LinuxPtyNative.PosixSpawn(out pid, path, actions, attr, argv, envp) }
}

internal shared class S3PtyShimNative {
    @LibraryImport("s3_pty_shim", EntryPoint: "s3_pty_set_nonblocking")
    internal func SetNonBlocking(fd int32) int32;

    @LibraryImport("s3_pty_shim", EntryPoint: "s3_pty_pidfd_open", SetLastError: true)
    internal func PidFdOpen(pid int32) int32;

    @LibraryImport("s3_pty_shim", EntryPoint: "s3_pty_pidfd_send_signal", SetLastError: true)
    internal func PidFdSendSignal(pidfd int32, sig int32) int32;

    @LibraryImport("s3_pty_shim", EntryPoint: "s3_pty_wait_status")
    internal func WaitStatus(info nint, pid int32, out status int32) int32;

    @LibraryImport("s3_pty_shim", EntryPoint: "s3_pty_read_supervised_status")
    internal func ReadSupervisedStatus(fd int32, out status int32) int32;

    @LibraryImport("s3_pty_shim", EntryPoint: "s3_pty_signal_reserved")
    internal func SignalReserved(fd int32, sig int32, includeRoot int32) int32;

    @LibraryImport("s3_pty_shim", EntryPoint: "s3_pty_set_process_group")
    internal func SetProcessGroup(group int32) int32;

    @LibraryImport("s3_pty_shim", EntryPoint: "s3_pty_darwin_proc_info")
    internal func DarwinProcInfo(
        pid int32,
        out ppid int32,
        out pgid int32,
        out isZombie int32,
        out startSec uint64,
        out startUsec uint64
    ) int32;

    @LibraryImport("s3_pty_shim", EntryPoint: "s3_pty_darwin_short_status")
    internal func DarwinShortStatus(pid int32, out isZombie int32) int32;

    @LibraryImport("s3_pty_shim", EntryPoint: "s3_pty_darwin_list_pids")
    internal func DarwinListPids(
        mode int32,
        filterId int32,
        outPids nint,
        capacity int32
    ) int32;

    @LibraryImport("s3_pty_shim", EntryPoint: "s3_pty_spawn")
    internal func Spawn(
        execPath nint,
        argv nint,
        envp nint,
        cwd nint,
        slavePath nint,
        masterFd int32,
        keepAliveSlaveFd int32,
        acquireControllingTerminal int32,
        oomScoreAdj int32,
        applyOomScoreAdj int32,
        abortBeforePidTransfer int32,
        out pid int32,
        out supervisorPid int32,
        out supervisorChannel int32,
        out rootPidFd int32
    ) int32;
}

internal shared class LinuxPtyNative {
    @LibraryImport("libc", EntryPoint: "posix_openpt", SetLastError: true)
    internal func PosixOpenPt(flags int32) int32;

    @LibraryImport("libc", EntryPoint: "grantpt", SetLastError: true)
    internal func GrantPt(fd int32) int32;

    @LibraryImport("libc", EntryPoint: "unlockpt", SetLastError: true)
    internal func UnlockPt(fd int32) int32;

    @LibraryImport("libc", EntryPoint: "ptsname_r", SetLastError: true)
    internal func PtsNameR(fd int32, buf nint, bufLen nuint) int32;

    @LibraryImport("libc", EntryPoint: "ioctl", SetLastError: true)
    internal func Ioctl(fd int32, request nuint, arg nint) int32;

    @LibraryImport("libc", EntryPoint: "fcntl", SetLastError: true)
    internal func Fcntl(fd int32, cmd int32, arg int32) int32;

    @LibraryImport("libc", EntryPoint: "open", SetLastError: true)
    internal func Open(path nint, flags int32, mode uint32) int32;

    @LibraryImport("libc", EntryPoint: "read", SetLastError: true)
    internal func Read(fd int32, buf nint, count nuint) nint;

    @LibraryImport("libc", EntryPoint: "write", SetLastError: true)
    internal func Write(fd int32, buf nint, count nuint) nint;

    @LibraryImport("libc", EntryPoint: "close", SetLastError: true)
    internal func Close(fd int32) int32;

    @LibraryImport("libc", EntryPoint: "poll", SetLastError: true)
    internal func Poll(ref fds UnixPollFd, nfds nuint, timeoutMs int32) int32;

    @LibraryImport("libc", EntryPoint: "kill", SetLastError: true)
    internal func Kill(pid int32, sig int32) int32;

    @LibraryImport("libc", EntryPoint: "waitpid", SetLastError: true)
    internal func WaitPid(pid int32, out status int32, options int32) int32;

    @LibraryImport("libc", EntryPoint: "waitid", SetLastError: true)
    internal func WaitId(idType int32, id uint32, info nint, options int32) int32;

    @LibraryImport("libc", EntryPoint: "prctl", SetLastError: true)
    internal func Prctl(option int32, arg2 nuint, arg3 nuint, arg4 nuint, arg5 nuint) int32;

    @LibraryImport("libc", EntryPoint: "realpath", StringMarshalling: StringMarshalling.Utf8, SetLastError: true)
    internal func RealPath(path string, resolvedPath nint) nint;

    @LibraryImport("libc", EntryPoint: "free")
    internal func Free(ptr nint);

    @LibraryImport("libc", EntryPoint: "posix_spawn_file_actions_init")
    internal func FileActionsInit(actions nint) int32;

    @LibraryImport("libc", EntryPoint: "posix_spawn_file_actions_destroy")
    internal func FileActionsDestroy(actions nint) int32;

    @LibraryImport("libc", EntryPoint: "posix_spawn_file_actions_addopen")
    internal func FileActionsAddOpen(actions nint, fd int32, path nint, oflag int32, mode uint32) int32;

    @LibraryImport("libc", EntryPoint: "posix_spawn_file_actions_adddup2")
    internal func FileActionsAddDup2(actions nint, fd int32, newFd int32) int32;

    @LibraryImport("libc", EntryPoint: "posix_spawnattr_init")
    internal func SpawnAttrInit(attr nint) int32;

    @LibraryImport("libc", EntryPoint: "posix_spawnattr_destroy")
    internal func SpawnAttrDestroy(attr nint) int32;

    @LibraryImport("libc", EntryPoint: "posix_spawnattr_setflags")
    internal func SpawnAttrSetFlags(attr nint, flags int16) int32;

    @LibraryImport("libc", EntryPoint: "posix_spawn")
    internal func PosixSpawn(out pid int32, path nint, actions nint, attr nint, argv nint, envp nint) int32;
}

internal shared class DarwinPtyNative {
    @LibraryImport("/usr/lib/libSystem.B.dylib", EntryPoint: "posix_openpt", SetLastError: true)
    internal func PosixOpenPt(flags int32) int32;

    @LibraryImport("/usr/lib/libSystem.B.dylib", EntryPoint: "grantpt", SetLastError: true)
    internal func GrantPt(fd int32) int32;

    @LibraryImport("/usr/lib/libSystem.B.dylib", EntryPoint: "unlockpt", SetLastError: true)
    internal func UnlockPt(fd int32) int32;

    @LibraryImport("/usr/lib/libSystem.B.dylib", EntryPoint: "ptsname", SetLastError: true)
    internal func PtsName(fd int32) nint;

    @LibraryImport("/usr/lib/libSystem.B.dylib", EntryPoint: "ioctl", SetLastError: true)
    internal func IoctlX64(fd int32, request nuint, arg nint) int32;

    // On Darwin arm64 (Apple Silicon AAPCS64), variadic arguments are passed on the stack rather than x2..x7.
    // Padding x2..x7 with six dummy nint arguments places the variadic arg at [sp + 0].
    @LibraryImport("/usr/lib/libSystem.B.dylib", EntryPoint: "ioctl", SetLastError: true)
    internal func IoctlArm64(
        fd int32,
        request nuint,
        pad2 nint,
        pad3 nint,
        pad4 nint,
        pad5 nint,
        pad6 nint,
        pad7 nint,
        arg nint
    ) int32;

    @LibraryImport("/usr/lib/libSystem.B.dylib", EntryPoint: "fcntl", SetLastError: true)
    internal func FcntlX64(fd int32, cmd int32, arg int32) int32;

    @LibraryImport("/usr/lib/libSystem.B.dylib", EntryPoint: "fcntl", SetLastError: true)
    internal func FcntlArm64(
        fd int32,
        cmd int32,
        pad2 nint,
        pad3 nint,
        pad4 nint,
        pad5 nint,
        pad6 nint,
        pad7 nint,
        arg nint
    ) int32;

    @LibraryImport("/usr/lib/libSystem.B.dylib", EntryPoint: "open", SetLastError: true)
    internal func OpenX64(path nint, flags int32, mode uint32) int32;

    @LibraryImport("/usr/lib/libSystem.B.dylib", EntryPoint: "open", SetLastError: true)
    internal func OpenArm64(
        path nint,
        flags int32,
        pad2 nint,
        pad3 nint,
        pad4 nint,
        pad5 nint,
        pad6 nint,
        pad7 nint,
        mode nint
    ) int32;

    @LibraryImport("/usr/lib/libSystem.B.dylib", EntryPoint: "read", SetLastError: true)
    internal func Read(fd int32, buf nint, count nuint) nint;

    @LibraryImport("/usr/lib/libSystem.B.dylib", EntryPoint: "write", SetLastError: true)
    internal func Write(fd int32, buf nint, count nuint) nint;

    @LibraryImport("/usr/lib/libSystem.B.dylib", EntryPoint: "close", SetLastError: true)
    internal func Close(fd int32) int32;

    @LibraryImport("/usr/lib/libSystem.B.dylib", EntryPoint: "poll", SetLastError: true)
    internal func Poll(ref fds UnixPollFd, nfds uint32, timeoutMs int32) int32;

    @LibraryImport("/usr/lib/libSystem.B.dylib", EntryPoint: "kill", SetLastError: true)
    internal func Kill(pid int32, sig int32) int32;

    @LibraryImport("/usr/lib/libSystem.B.dylib", EntryPoint: "waitpid", SetLastError: true)
    internal func WaitPid(pid int32, out status int32, options int32) int32;

    @LibraryImport("/usr/lib/libSystem.B.dylib", EntryPoint: "waitid", SetLastError: true)
    internal func WaitId(idType int32, id uint32, info nint, options int32) int32;

    @LibraryImport("/usr/lib/libSystem.B.dylib", EntryPoint: "realpath", StringMarshalling: StringMarshalling.Utf8, SetLastError: true)
    internal func RealPath(path string, resolvedPath nint) nint;

    @LibraryImport("/usr/lib/libSystem.B.dylib", EntryPoint: "free")
    internal func Free(ptr nint);

    @LibraryImport("/usr/lib/libSystem.B.dylib", EntryPoint: "posix_spawn_file_actions_init")
    internal func FileActionsInit(actions nint) int32;

    @LibraryImport("/usr/lib/libSystem.B.dylib", EntryPoint: "posix_spawn_file_actions_destroy")
    internal func FileActionsDestroy(actions nint) int32;

    @LibraryImport("/usr/lib/libSystem.B.dylib", EntryPoint: "posix_spawn_file_actions_addopen")
    internal func FileActionsAddOpen(actions nint, fd int32, path nint, oflag int32, mode uint32) int32;

    @LibraryImport("/usr/lib/libSystem.B.dylib", EntryPoint: "posix_spawn_file_actions_adddup2")
    internal func FileActionsAddDup2(actions nint, fd int32, newFd int32) int32;

    @LibraryImport("/usr/lib/libSystem.B.dylib", EntryPoint: "posix_spawnattr_init")
    internal func SpawnAttrInit(attr nint) int32;

    @LibraryImport("/usr/lib/libSystem.B.dylib", EntryPoint: "posix_spawnattr_destroy")
    internal func SpawnAttrDestroy(attr nint) int32;

    @LibraryImport("/usr/lib/libSystem.B.dylib", EntryPoint: "posix_spawnattr_setflags")
    internal func SpawnAttrSetFlags(attr nint, flags int16) int32;

    @LibraryImport("/usr/lib/libSystem.B.dylib", EntryPoint: "posix_spawn")
    internal func PosixSpawn(out pid int32, path nint, actions nint, attr nint, argv nint, envp nint) int32;
}
