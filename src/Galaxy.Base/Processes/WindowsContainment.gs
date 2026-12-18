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
import System.Threading.Tasks

internal class WindowsContainment : ContainmentBackend {
    private let job SafeFileHandle
    private let process SafeFileHandle
    private let pid int32
    private let input Stream
    private let output Stream
    private let error Stream

    private init(job SafeFileHandle, process SafeFileHandle, pid int32, input Stream, output Stream, error Stream) {
        this.job = job
        this.process = process
        this.pid = pid
        this.input = input
        this.output = output
        this.error = error
    }

    public prop RootPid int32 { get { return pid } }
    public prop StandardInput Stream { get { return input } }
    public prop StandardOutput Stream { get { return output } }
    public prop StandardError Stream { get { return error } }
    public prop Limitation string? { get { return nil } }

    public func SnapshotAsync() Task[ContainmentSnapshot] {
        var exit int32? = nil
        let wait = WindowsNative.WaitForSingleObject(process, 0)
        if wait == 0 {
            Check(WindowsNative.GetExitCodeProcess(process, out let code))
            exit = int32(code)
        } else if wait != 258 {
            Check(0)
        }

        var slots = 16
        for {
            let size = 8 + slots * IntPtr.Size
            let info = Marshal.AllocHGlobal(size)
            try {
                if WindowsNative.QueryJob(job, 3, info, uint32(size), 0) != 0 {
                    let members = List[int32]()
                    let count = Marshal.ReadInt32(info, 4)
                    for i in 0 ... count {
                        members.Add(int32(Marshal.ReadIntPtr(info, 8 + i * IntPtr.Size)))
                    }
                    return Task.FromResult(ContainmentSnapshot(exit, members, false))
                }
                if Marshal.GetLastPInvokeError() != 234 {
                    Check(0)
                }
            } finally {
                Marshal.FreeHGlobal(info)
            }
            slots *= 2
        }
    }

    public func SignalAsync(hard bool) Task {
        if hard {
            Check(WindowsNative.TerminateJob(job, 1))
        } else {
            // Windows provides no cooperative, job-scoped process-tree signal.
            input.Dispose()
        }
        return Task.CompletedTask
    }

    public func ReleaseAsync() Task {
        // Close the non-inheritable kill-on-close handle even if confirmation fails.
        job.Dispose()
        process.Dispose()
        input.Dispose()
        output.Dispose()
        error.Dispose()
        return Task.CompletedTask
    }

    shared {
        internal func Start(info ProcessStartInfo, token CancellationToken) ContainmentBackend {
            let job = WindowsNative.CreateJob(0, 0)
            let streams = List[NamedPipeServerStream]()
            try {
                if job.IsInvalid {
                    Check(0)
                }
                var limits = default(WindowsJobLimits)
                limits.Basic.Flags = 0x2000 // KILL_ON_JOB_CLOSE; no breakaway flags.
                Check(WindowsNative.SetJob(job, 9, ref limits, uint32(Marshal.SizeOf[WindowsJobLimits]())))
                let name = "gx-pc-${Guid.NewGuid():N}"
                let input = MakePipe("$name-i", PipeDirection.Out, streams)
                let output = MakePipe("$name-o", PipeDirection.In, streams)
                let error = MakePipe("$name-e", PipeDirection.In, streams)
                using let stdinRead = OpenChildPipe("$name-i", true)
                using let stdoutWrite = OpenChildPipe("$name-o", false)
                using let stderrWrite = OpenChildPipe("$name-e", false)
                // OpenChildPipe already connected each client via CreateFile.
                // These calls only acknowledge ERROR_PIPE_CONNECTED.
                input.WaitForConnection()
                output.WaitForConnection()
                error.WaitForConnection()
                token.ThrowIfCancellationRequested()
                let child = Create(job, info, stdinRead, stdoutWrite, stderrWrite)
                using let thread = SafeFileHandle(child.Thread, true)
                return WindowsContainment(job, SafeFileHandle(child.Process, true), int32(child.Pid), input, output, error)
            } catch (Exception) {
                job.Dispose()
                for stream in streams {
                    stream.Dispose()
                }
                rethrow
            }
        }

        private func Create(job SafeFileHandle, info ProcessStartInfo, stdinRead SafeFileHandle,
                            stdoutWrite SafeFileHandle, stderrWrite SafeFileHandle) WindowsProcessInfo {
            let allocations = List[nint]()
            var attributes nint = 0
            var attributesReady = false
            try {
                var size nuint = 0
                let _ = WindowsNative.InitAttributes(0, 2, 0, ref size)
                if size == 0 {
                    Check(0)
                }
                attributes = Allocate(nint(size), allocations)
                Check(WindowsNative.InitAttributes(attributes, 2, 0, ref size))
                attributesReady = true
                let jobs = Allocate(IntPtr.Size, allocations)
                Marshal.WriteIntPtr(jobs, job.DangerousGetHandle())
                Check(WindowsNative.SetAttribute(attributes, 0, 0x0002000D, jobs, nuint(IntPtr.Size), 0, 0))

                let command = StringBuilder()
                AppendQuoted(command, info.FileName)
                for arg in info.ArgumentList {
                    let _ = command.Append(' ')
                    AppendQuoted(command, arg)
                }
                let names = List[string](info.Environment.Keys)
                names.Sort(StringComparer.OrdinalIgnoreCase)
                let environment = StringBuilder()
                for name in names {
                    if let value = info.Environment[name] {
                        let _ = environment.Append(name).Append('=').Append(value).Append('\0')
                    }
                }
                // StringToHGlobalUni adds the second terminator.
                let _ = environment.Append('\0')
                let file = Wide(info.FileName, allocations)
                let args = Wide(command.ToString(), allocations)
                let env = Wide(environment.ToString(), allocations)
                let cwd = if info.WorkingDirectory.Length == 0 { 0 } else { Wide(info.WorkingDirectory, allocations) }
                let handles = Allocate(IntPtr.Size * 3, allocations)
                let child = WindowsHandleInheritance.WithDuplicates(stdinRead, stdoutWrite, stderrWrite, DuplicateForChild,
                    (input, output, error) -> CreateWithHandles(file, args, env, cwd, attributes, handles, input, output, error))
                GC.KeepAlive(job)
                return child
            } finally {
                if attributesReady {
                    WindowsNative.DeleteAttributes(attributes)
                }
                for ptr in allocations {
                    Marshal.FreeHGlobal(ptr)
                }
            }
        }

        private func CreateWithHandles(file nint, args nint, env nint, cwd nint, attributes nint, handles nint,
                                       input SafeFileHandle, output SafeFileHandle, error SafeFileHandle) WindowsProcessInfo {
            var startup = default(WindowsStartupInfoEx)
            startup.Size = uint32(Marshal.SizeOf[WindowsStartupInfoEx]())
            startup.Flags = 0x100
            startup.Input = input.DangerousGetHandle()
            startup.Output = output.DangerousGetHandle()
            startup.Error = error.DangerousGetHandle()
            startup.Attributes = attributes
            Marshal.WriteIntPtr(handles, 0, startup.Input)
            Marshal.WriteIntPtr(handles, IntPtr.Size, startup.Output)
            Marshal.WriteIntPtr(handles, IntPtr.Size * 2, startup.Error)
            Check(WindowsNative.SetAttribute(attributes, 0, 0x00020002, handles, nuint(IntPtr.Size * 3), 0, 0))
            // The Job List attribute applies before the child executes.
            Check(WindowsNative.CreateProcess(file, args, 0, 0, 1, 0x08080400, env, cwd, ref startup, out let child))
            return child
        }

        private func DuplicateForChild(source SafeFileHandle) SafeFileHandle {
            let self = nint(-1) // GetCurrentProcess pseudo-handle.
            Check(WindowsNative.DuplicateHandle(self, source, self, out let duplicate, 0, 1, 2))
            return SafeFileHandle(duplicate, true)
        }

        private func MakePipe(name string, direction PipeDirection, streams List[NamedPipeServerStream]) NamedPipeServerStream {
            let server = NamedPipeServerStream(name, direction, 1, PipeTransmissionMode.Byte,
                                               PipeOptions.Asynchronous | PipeOptions.CurrentUserOnly)
            streams.Add(server)
            return server
        }

        private func OpenChildPipe(name string, childReads bool) SafeFileHandle {
            var security = default(WindowsSecurityAttributes)
            security.Size = uint32(Marshal.SizeOf[WindowsSecurityAttributes]())
            let path = Marshal.StringToHGlobalUni("\\\\.\\pipe\\$name")
            try {
                let handle = WindowsNative.OpenFile(path, if childReads { 0x80000000U } else { 0x40000000U },
                                                    0, ref security, 3, 0, 0)
                if handle.IsInvalid {
                    Check(0)
                }
                return handle
            } finally {
                Marshal.FreeHGlobal(path)
            }
        }

        private func Allocate(bytes nint, allocations List[nint]) nint {
            let ptr = Marshal.AllocHGlobal(bytes)
            allocations.Add(ptr)
            return ptr
        }

        private func Wide(value string, allocations List[nint]) nint {
            let ptr = Marshal.StringToHGlobalUni(value)
            allocations.Add(ptr)
            return ptr
        }

        private func AppendQuoted(command StringBuilder, argument string) {
            let _ = command.Append('"')
            var slashes = 0
            for ch in argument {
                if ch == '\\' {
                    slashes += 1
                } else {
                    if ch == '"' {
                        let _ = command.Append('\\', slashes + 1)
                    }
                    let _ = command.Append('\\', slashes).Append(ch)
                    slashes = 0
                }
            }
            let _ = command.Append('\\', slashes * 2).Append('"')
        }

        private func Check(result int32) {
            if result == 0 {
                throw Win32Exception(Marshal.GetLastPInvokeError())
            }
        }
    }
}

internal shared class WindowsHandleInheritance {
    private let gate object = Object()

    internal func WithDuplicates[T](input SafeFileHandle, output SafeFileHandle, error SafeFileHandle,
                                    duplicate Func[SafeFileHandle, SafeFileHandle],
                                    create Func[SafeFileHandle, SafeFileHandle, SafeFileHandle, T]) T {
        lock gate {
            using let childInput = duplicate(input)
            using let childOutput = duplicate(output)
            using let childError = duplicate(error)
            return create(childInput, childOutput, childError)
        }
    }
}

@StructLayout(LayoutKind.Sequential)
internal struct WindowsSecurityAttributes {
    public var Size uint32
    public var Descriptor nint
    public var Inherit int32
}

@StructLayout(LayoutKind.Sequential)
internal struct WindowsStartupInfoEx {
    public var Size uint32
    public var Reserved nint
    public var Desktop nint
    public var Title nint
    public var X uint32
    public var Y uint32
    public var Width uint32
    public var Height uint32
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
internal struct WindowsProcessInfo {
    public var Process nint
    public var Thread nint
    public var Pid uint32
    public var Tid uint32
}

@StructLayout(LayoutKind.Sequential)
internal struct WindowsBasicJobLimits {
    public var ProcessTime int64
    public var JobTime int64
    public var Flags uint32
    public var MinimumWorkingSet nuint
    public var MaximumWorkingSet nuint
    public var ActiveProcesses uint32
    public var Affinity nuint
    public var Priority uint32
    public var Scheduling uint32
}

@StructLayout(LayoutKind.Sequential)
internal struct WindowsJobLimits {
    public var Basic WindowsBasicJobLimits
    public var ReadOperations uint64
    public var WriteOperations uint64
    public var OtherOperations uint64
    public var ReadBytes uint64
    public var WriteBytes uint64
    public var OtherBytes uint64
    public var ProcessMemory nuint
    public var JobMemory nuint
    public var PeakProcessMemory nuint
    public var PeakJobMemory nuint
}

internal shared class WindowsNative {
    @DllImport("kernel32.dll", EntryPoint: "CreateJobObjectW", SetLastError: true)
    internal func CreateJob(security nint, name nint) SafeFileHandle;
    @DllImport("kernel32.dll", EntryPoint: "SetInformationJobObject", SetLastError: true)
    internal func SetJob(job SafeFileHandle, infoClass int32, ref limits WindowsJobLimits, size uint32) int32;
    @DllImport("kernel32.dll", EntryPoint: "QueryInformationJobObject", SetLastError: true)
    internal func QueryJob(job SafeFileHandle, infoClass int32, buffer nint, size uint32, written nint) int32;
    @DllImport("kernel32.dll", EntryPoint: "TerminateJobObject", SetLastError: true)
    internal func TerminateJob(job SafeFileHandle, code uint32) int32;
    @DllImport("kernel32.dll", EntryPoint: "CreateFileW", SetLastError: true)
    internal func OpenFile(file nint, access uint32, share uint32, ref attributes WindowsSecurityAttributes,
                           disposition uint32, flags uint32, templateHandle nint) SafeFileHandle;
    @DllImport("kernel32.dll", EntryPoint: "DuplicateHandle", SetLastError: true)
    internal func DuplicateHandle(sourceProcess nint, source SafeFileHandle, targetProcess nint, out target nint,
                                  access uint32, inherit int32, options uint32) int32;
    @DllImport("kernel32.dll", EntryPoint: "InitializeProcThreadAttributeList", SetLastError: true)
    internal func InitAttributes(list nint, count uint32, flags uint32, ref size nuint) int32;
    @DllImport("kernel32.dll", EntryPoint: "UpdateProcThreadAttribute", SetLastError: true)
    internal func SetAttribute(list nint, flags uint32, attribute nuint, value nint, size nuint,
                               previous nint, returned nint) int32;
    @DllImport("kernel32.dll", EntryPoint: "DeleteProcThreadAttributeList")
    internal func DeleteAttributes(list nint);
    @DllImport("kernel32.dll", EntryPoint: "CreateProcessW", SetLastError: true)
    internal func CreateProcess(file nint, command nint, processSecurity nint, threadSecurity nint, inherit int32,
                                flags uint32, environment nint, cwd nint, ref startup WindowsStartupInfoEx,
                                out process WindowsProcessInfo) int32;
    @DllImport("kernel32.dll", EntryPoint: "WaitForSingleObject", SetLastError: true)
    internal func WaitForSingleObject(process SafeFileHandle, milliseconds uint32) uint32;
    @DllImport("kernel32.dll", EntryPoint: "GetExitCodeProcess", SetLastError: true)
    internal func GetExitCodeProcess(process SafeFileHandle, out code uint32) int32;
}
