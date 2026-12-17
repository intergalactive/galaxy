package Spike.S4.ConPtyJob

import Microsoft.Win32.SafeHandles
import System
import System.ComponentModel
import System.Runtime.InteropServices

public open class SafeJobHandle : SafeHandleZeroOrMinusOneIsInvalid {
    protected init(value nint) : base(true) {
        SetHandle(value)
    }

    protected open override func ReleaseHandle() bool -> Native.CloseHandle(handle) != 0

    shared {
        internal func Create() SafeJobHandle {
            let raw = Native.CreateJobObjectW(IntPtr.Zero, IntPtr.Zero)
            if raw == IntPtr.Zero {
                throw Win32Exception(Marshal.GetLastPInvokeError())
            }
            let job = SafeJobHandle(raw)
            try {
                var limits = default(JobObjectExtendedLimitInformation)
                limits.BasicLimitInformation.LimitFlags = Native.JobObjectLimitKillOnJobClose
                if Native.SetInformationJobObject(
                    raw, Native.JobObjectExtendedLimitInformationClass, ref limits,
                    uint32(Marshal.SizeOf[JobObjectExtendedLimitInformation]())
                ) == 0 {
                    throw Win32Exception(Marshal.GetLastPInvokeError())
                }
                return job
            } catch (Exception) {
                job.Dispose()
                rethrow
            }
        }
    }
}

internal class SafeThreadHandle : SafeHandleZeroOrMinusOneIsInvalid {
    internal init(value nint) : base(true) {
        SetHandle(value)
    }

    protected override func ReleaseHandle() bool -> Native.CloseHandle(handle) != 0
}

internal class SafePseudoConsoleHandle : SafeHandleZeroOrMinusOneIsInvalid {
    internal init(value nint) : base(true) {
        SetHandle(value)
    }

    protected override func ReleaseHandle() bool {
        Native.ClosePseudoConsole(handle)
        return true
    }
}

internal class SafeUnicodeBuffer : SafeHandleZeroOrMinusOneIsInvalid {
    internal init(text string) : base(true) {
        SetHandle(Marshal.StringToHGlobalUni(text))
    }

    protected override func ReleaseHandle() bool {
        Marshal.FreeHGlobal(handle)
        return true
    }
}

internal class SafeProcThreadAttributeList : SafeHandleZeroOrMinusOneIsInvalid {
    private var handles nint = IntPtr.Zero

    internal init() : base(true) {
        var bytes = nuint(0)
        let _ = Native.InitializeProcThreadAttributeList(IntPtr.Zero, 1U, 0U, ref bytes)
        if bytes == nuint(0) {
            throw Win32Exception(Marshal.GetLastPInvokeError())
        }
        let memory = Marshal.AllocHGlobal(nint(bytes))
        if Native.InitializeProcThreadAttributeList(memory, 1U, 0U, ref bytes) == 0 {
            let error = Marshal.GetLastPInvokeError()
            Marshal.FreeHGlobal(memory)
            throw Win32Exception(error)
        }
        SetHandle(memory)
    }

    internal func AttachConsole(console SafePseudoConsoleHandle) {
        // PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE expects the HPCON itself, not its address.
        Update(Native.ProcThreadAttributePseudoConsole, console.DangerousGetHandle(), IntPtr.Size)
    }

    internal func AttachPipes(input nint, output nint) {
        // stdout and stderr share the output pipe. Keep the array alive through Delete.
        handles = Marshal.AllocHGlobal(2 * IntPtr.Size)
        Marshal.WriteIntPtr(handles, 0, input)
        Marshal.WriteIntPtr(handles, IntPtr.Size, output)
        Update(Native.ProcThreadAttributeHandleList, handles, 2 * IntPtr.Size)
    }

    private func Update(key nint, value nint, bytes int32) {
        if Native.UpdateProcThreadAttribute(
            handle, 0U, key, value, nuint(bytes), IntPtr.Zero, IntPtr.Zero
        ) == 0 {
            throw Win32Exception(Marshal.GetLastPInvokeError())
        }
    }

    protected override func ReleaseHandle() bool {
        Native.DeleteProcThreadAttributeList(handle)
        Marshal.FreeHGlobal(handle)
        Marshal.FreeHGlobal(handles)
        return true
    }
}

internal class PipePair : IDisposable {
    internal let Read SafeFileHandle
    internal let Write SafeFileHandle

    internal init(inheritRead bool, inheritWrite bool) {
        var attributes = default(SecurityAttributes)
        attributes.Length = uint32(Marshal.SizeOf[SecurityAttributes]())
        var readEnd = IntPtr.Zero
        var writeEnd = IntPtr.Zero
        if Native.CreatePipe(out readEnd, out writeEnd, ref attributes, 0U) == 0 {
            throw Win32Exception(Marshal.GetLastPInvokeError())
        }
        Read = SafeFileHandle(readEnd, true)
        Write = SafeFileHandle(writeEnd, true)
        if (inheritRead && Native.SetHandleInformation(readEnd, Native.HandleFlagInherit, Native.HandleFlagInherit) == 0) ||
           (inheritWrite && Native.SetHandleInformation(writeEnd, Native.HandleFlagInherit, Native.HandleFlagInherit) == 0) {
            let error = Marshal.GetLastPInvokeError()
            Dispose()
            throw Win32Exception(error)
        }
    }

    public func Dispose() {
        Read.Dispose()
        Write.Dispose()
    }
}
