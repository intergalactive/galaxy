package Spike.S4.ConPtyJob

import System
import System.Runtime.InteropServices

@StructLayout(LayoutKind.Sequential)
public struct Coord {
    public var X int16
    public var Y int16
}

@StructLayout(LayoutKind.Sequential)
public struct SecurityAttributes {
    public var Length uint32
    public var SecurityDescriptor nint
    public var InheritHandle int32
}

@StructLayout(LayoutKind.Sequential)
public struct StartupInfoW {
    public var Cb uint32
    public var Reserved nint
    public var Desktop nint
    public var Title nint
    public var X uint32
    public var Y uint32
    public var XSize uint32
    public var YSize uint32
    public var XCountChars uint32
    public var YCountChars uint32
    public var FillAttribute uint32
    public var Flags uint32
    public var ShowWindow uint16
    public var CbReserved2 uint16
    public var LpReserved2 nint
    public var StdInput nint
    public var StdOutput nint
    public var StdError nint
}

@StructLayout(LayoutKind.Sequential)
public struct StartupInfoExW {
    public var StartupInfo StartupInfoW
    public var AttributeList nint
}

@StructLayout(LayoutKind.Sequential)
public struct ProcessInformation {
    public var ProcessHandle nint
    public var ThreadHandle nint
    public var ProcessId uint32
    public var ThreadId uint32
}

@StructLayout(LayoutKind.Sequential)
public struct JobObjectBasicLimitInformation {
    public var PerProcessUserTimeLimit int64
    public var PerJobUserTimeLimit int64
    public var LimitFlags uint32
    public var MinimumWorkingSetSize nuint
    public var MaximumWorkingSetSize nuint
    public var ActiveProcessLimit uint32
    public var Affinity nuint
    public var PriorityClass uint32
    public var SchedulingClass uint32
}

@StructLayout(LayoutKind.Sequential)
public struct IoCounters {
    public var ReadOperationCount uint64
    public var WriteOperationCount uint64
    public var OtherOperationCount uint64
    public var ReadTransferCount uint64
    public var WriteTransferCount uint64
    public var OtherTransferCount uint64
}

@StructLayout(LayoutKind.Sequential)
public struct JobObjectExtendedLimitInformation {
    public var BasicLimitInformation JobObjectBasicLimitInformation
    public var IoInfo IoCounters
    public var ProcessMemoryLimit nuint
    public var JobMemoryLimit nuint
    public var PeakProcessMemoryUsed nuint
    public var PeakJobMemoryUsed nuint
}

internal shared class Native {
    internal const HandleFlagInherit uint32 = 0x00000001U
    internal const StartfUseStdHandles uint32 = 0x00000100U
    internal const CreateSuspended uint32 = 0x00000004U
    internal const CreateUnicodeEnvironment uint32 = 0x00000400U
    internal const ExtendedStartupInfoPresent uint32 = 0x00080000U
    internal const CreateNoWindow uint32 = 0x08000000U
    internal const JobObjectExtendedLimitInformationClass int32 = 9
    internal const JobObjectLimitKillOnJobClose uint32 = 0x00002000U
    internal let ProcThreadAttributePseudoConsole nint = nint(0x00020016)
    internal let ProcThreadAttributeHandleList nint = nint(0x00020002)

    @LibraryImport("kernel32.dll", EntryPoint: "CreatePseudoConsole")
    internal func CreatePseudoConsole(size Coord, input nint, output nint, flags uint32, out console nint) int32;

    @LibraryImport("kernel32.dll", EntryPoint: "ResizePseudoConsole")
    internal func ResizePseudoConsole(console nint, size Coord) int32;

    @LibraryImport("kernel32.dll", EntryPoint: "ClosePseudoConsole")
    internal func ClosePseudoConsole(console nint);

    @LibraryImport("kernel32.dll", EntryPoint: "CreatePipe", SetLastError: true)
    internal func CreatePipe(out readPipe nint, out writePipe nint, ref attributes SecurityAttributes, size uint32) int32;

    @LibraryImport("kernel32.dll", EntryPoint: "SetHandleInformation", SetLastError: true)
    internal func SetHandleInformation(handle nint, mask uint32, flags uint32) int32;

    @LibraryImport("kernel32.dll", EntryPoint: "InitializeProcThreadAttributeList", SetLastError: true)
    internal func InitializeProcThreadAttributeList(list nint, count uint32, flags uint32, ref bytes nuint) int32;

    @LibraryImport("kernel32.dll", EntryPoint: "UpdateProcThreadAttribute", SetLastError: true)
    internal func UpdateProcThreadAttribute(
        list nint, flags uint32, attribute nint, value nint, bytes nuint, previous nint, returnedSize nint
    ) int32;

    @LibraryImport("kernel32.dll", EntryPoint: "DeleteProcThreadAttributeList")
    internal func DeleteProcThreadAttributeList(list nint);

    @LibraryImport("kernel32.dll", EntryPoint: "CreateProcessW", SetLastError: true)
    internal func CreateProcessW(
        applicationName nint, commandLine nint, processAttributes nint, threadAttributes nint,
        inheritHandles int32, creationFlags uint32, environment nint, currentDirectory nint,
        ref startupInfo StartupInfoExW, out processInformation ProcessInformation
    ) int32;

    @LibraryImport("kernel32.dll", EntryPoint: "CreateJobObjectW", SetLastError: true)
    internal func CreateJobObjectW(attributes nint, name nint) nint;

    @LibraryImport("kernel32.dll", EntryPoint: "SetInformationJobObject", SetLastError: true)
    internal func SetInformationJobObject(
        job nint, infoClass int32, ref info JobObjectExtendedLimitInformation, bytes uint32
    ) int32;

    @LibraryImport("kernel32.dll", EntryPoint: "AssignProcessToJobObject", SetLastError: true)
    internal func AssignProcessToJobObject(job nint, process nint) int32;

    @LibraryImport("kernel32.dll", EntryPoint: "TerminateJobObject", SetLastError: true)
    internal func TerminateJobObject(job nint, exitCode uint32) int32;

    @LibraryImport("kernel32.dll", EntryPoint: "ResumeThread", SetLastError: true)
    internal func ResumeThread(thread nint) uint32;

    @LibraryImport("kernel32.dll", EntryPoint: "TerminateProcess", SetLastError: true)
    internal func TerminateProcess(process nint, exitCode uint32) int32;

    @LibraryImport("kernel32.dll", EntryPoint: "CloseHandle", SetLastError: true)
    internal func CloseHandle(handle nint) int32;

    @LibraryImport("kernel32.dll", EntryPoint: "WaitForSingleObject", SetLastError: true)
    internal func WaitForSingleObject(handle nint, milliseconds uint32) uint32;

    @LibraryImport("kernel32.dll", EntryPoint: "GetExitCodeProcess", SetLastError: true)
    internal func GetExitCodeProcess(process nint, out exitCode uint32) int32;

    @LibraryImport("kernel32.dll", EntryPoint: "GetProcessHandleCount", SetLastError: true)
    internal func GetProcessHandleCount(process nint, out count uint32) int32;

    @LibraryImport("kernel32.dll", EntryPoint: "GetConsoleWindow")
    internal func GetConsoleWindow() nint;

    @LibraryImport("user32.dll", EntryPoint: "IsWindowVisible")
    internal func IsWindowVisible(window nint) int32;

    @LibraryImport("kernel32.dll", EntryPoint: "GetEnvironmentStringsW", SetLastError: true)
    internal func GetEnvironmentStringsW() nint;

    @LibraryImport("kernel32.dll", EntryPoint: "FreeEnvironmentStringsW")
    internal func FreeEnvironmentStringsW(block nint) int32;
}
