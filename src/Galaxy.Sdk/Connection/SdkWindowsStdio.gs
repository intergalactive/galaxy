package Galaxy.Sdk

import Galaxy.ProcessSupport
import Microsoft.Win32.SafeHandles
import System
import System.ComponentModel
import System.Diagnostics
import System.Linq
import System.Runtime.InteropServices
import System.Text

internal shared class SdkWindowsStdio {
    internal func Spawn(launch SdkProcessLaunch, input SafePipeHandle, output SafePipeHandle,
                        error SafePipeHandle, beforeDuplicate Action?) (int32, SafeFileHandle) {
        var size nuint = 0
        let _ = InitAttributes(0, 1, 0, ref size)
        if size == 0 { Check(0) }
        let attributes = Marshal.AllocHGlobal(nint(size))
        var handles nint = 0
        var ready = false
        try {
            Check(InitAttributes(attributes, 1, 0, ref size))
            ready = true
            handles = Marshal.AllocHGlobal(3 * IntPtr.Size)
            var startup = default(SdkWindowsStartupInfo)
            startup.Size = uint32(Marshal.SizeOf[SdkWindowsStartupInfo]())
            startup.Flags = 0x101 // STARTF_USESTDHANDLES | STARTF_USESHOWWINDOW
            startup.Show = 0 // SW_HIDE
            startup.Attributes = attributes
            return CreateChild(launch, ref startup, handles, input, output, error, beforeDuplicate)
        } finally {
            if ready { DeleteAttributes(attributes) }
            Marshal.FreeHGlobal(handles)
            Marshal.FreeHGlobal(attributes)
        }
    }

    private func CreateChild(launch SdkProcessLaunch, ref startup SdkWindowsStartupInfo, handles nint,
                             input SafePipeHandle, output SafePipeHandle, error SafePipeHandle,
                             beforeDuplicate Action?) (int32, SafeFileHandle) {
        let info = launch.StartInfo
        let command = StringBuilder()
        WindowsArgumentEscaper.AppendQuotedArgument(command, info.FileName)
        let _ = command.Append(' ').Append(info.Arguments)
        let environment = StringBuilder()
        for entry in launch.WindowsEnvironment!!.OrderBy(pair -> pair.Key, StringComparer.OrdinalIgnoreCase) {
            let _ = environment.Append(entry.Key).Append('=').Append(entry.Value).Append('\0')
        }
        let _ = environment.Append('\0')
        let block = Marshal.StringToHGlobalUni(environment.ToString())
        var args nint = 0
        try {
            // CreateProcessW requires a writable command line and uses the supplied block as-is.
            args = Marshal.StringToHGlobalUni(command.ToString())
            beforeDuplicate?.Invoke()
            let (result, code, child) = SpawnWithDuplicates(info, args, block, ref startup, handles, input, output, error)
            if result == 0 { throw Win32Exception(code) }
            using let thread = SafeFileHandle(child.Thread, true)
            return (int32(child.Pid), SafeFileHandle(child.Process, true))
        } finally {
            Marshal.FreeHGlobal(args)
            Marshal.FreeHGlobal(block)
        }
    }

    private func SpawnWithDuplicates(info ProcessStartInfo, args nint, block nint, ref startup SdkWindowsStartupInfo,
                                     handles nint, input SafePipeHandle, output SafePipeHandle,
                                     error SafePipeHandle) (int32, int32, SdkWindowsProcessInfo) {
        let process = GetCurrentProcess()
        using let stdin = DuplicateForChild(process, input)
        using let stdout = DuplicateForChild(process, output)
        using let stderr = DuplicateForChild(process, error)
        startup.Input = stdin.DangerousGetHandle()
        startup.Output = stdout.DangerousGetHandle()
        startup.Error = stderr.DangerousGetHandle()
        Marshal.WriteIntPtr(handles, 0, startup.Input)
        Marshal.WriteIntPtr(handles, IntPtr.Size, startup.Output)
        Marshal.WriteIntPtr(handles, 2 * IntPtr.Size, startup.Error)
        Check(SetAttribute(startup.Attributes, 0, 0x00020002, handles, nuint(3 * IntPtr.Size), 0, 0))
        let flags uint32 = 0x00080410U // Extended startup, Unicode environment, new console.
        let result = CreateProcess(info.FileName, args, 0, 0, 1, flags, block, info.WorkingDirectory,
            ref startup, out let child)
        return (result, result == 0 ? Marshal.GetLastWin32Error() : 0, child)
    }

    private func DuplicateForChild(process nint, source SafePipeHandle) SafeFileHandle {
        Check(DuplicateHandle(process, source, process, out let duplicate, 0, 1, 2)) // DUPLICATE_SAME_ACCESS
        return SafeFileHandle(duplicate, true)
    }

    internal func Stop(process SafeFileHandle) {
        let state = Wait(process, 0)
        if state == 0 { return }
        if state != 258 { Check(0) }
        if Terminate(process, 1) == 0 {
            let code = Marshal.GetLastWin32Error()
            if Wait(process, 0) != 0 { throw Win32Exception(code, "Could not stop the runtime process.") }
        }
    }

    private func Check(result int32) {
        if result == 0 { throw Win32Exception(Marshal.GetLastWin32Error()) }
    }

    @DllImport("kernel32.dll")
    private func GetCurrentProcess() nint;
    @DllImport("kernel32.dll", SetLastError: true)
    private func DuplicateHandle(sourceProcess nint, source SafePipeHandle, targetProcess nint, out target nint,
                                 access uint32, inherit int32, options uint32) int32;
    @DllImport("kernel32.dll", EntryPoint: "InitializeProcThreadAttributeList", SetLastError: true)
    private func InitAttributes(list nint, count uint32, flags uint32, ref size nuint) int32;
    @DllImport("kernel32.dll", EntryPoint: "UpdateProcThreadAttribute", SetLastError: true)
    private func SetAttribute(list nint, flags uint32, attribute nuint, value nint, size nuint,
                              previous nint, returned nint) int32;
    @DllImport("kernel32.dll", EntryPoint: "DeleteProcThreadAttributeList")
    private func DeleteAttributes(list nint);
    @DllImport("kernel32.dll", EntryPoint: "CreateProcessW", CharSet: CharSet.Unicode, ExactSpelling: true, SetLastError: true)
    private func CreateProcess(file string, command nint, processSecurity nint, threadSecurity nint, inherit int32,
                               flags uint32, environment nint, cwd string, ref startup SdkWindowsStartupInfo,
                               out child SdkWindowsProcessInfo) int32;
    @DllImport("kernel32.dll", EntryPoint: "WaitForSingleObject", SetLastError: true)
    private func Wait(process SafeFileHandle, milliseconds uint32) uint32;
    @DllImport("kernel32.dll", EntryPoint: "TerminateProcess", SetLastError: true)
    private func Terminate(process SafeFileHandle, code uint32) int32;
}

@StructLayout(LayoutKind.Sequential)
internal struct SdkWindowsStartupInfo {
    public var Size uint32
    public var Reserved nint
    public var Desktop nint
    public var Title nint
    public var X uint32
    public var Y uint32
    public var Columns uint32
    public var Rows uint32
    public var Fill uint32
    public var Flags uint32
    public var Show uint16
    public var ReservedSize uint16
    public var Reserved2 nint
    public var Input nint
    public var Output nint
    public var Error nint
    public var Attributes nint
}

@StructLayout(LayoutKind.Sequential)
internal struct SdkWindowsProcessInfo {
    public var Process nint
    public var Thread nint
    public var Pid uint32
    public var Tid uint32
}
