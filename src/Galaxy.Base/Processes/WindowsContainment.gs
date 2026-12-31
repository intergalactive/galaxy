package Galaxy.Base.Processes

import Galaxy.ProcessSupport
import Microsoft.Win32.SafeHandles
import System
import System.Collections.Generic
import System.ComponentModel
import System.Diagnostics
import System.Globalization
import System.IO
import System.IO.Pipes
import System.Runtime.InteropServices
import System.Text
import System.Threading.Tasks

internal shared class WindowsContainment {
    private func Snapshot(job SafeFileHandle, process SafeFileHandle, rootPid int32) string {
        let exit = TryExitCode(process)
        if exit != nil && ActiveProcesses(job) == 0 {
            return "${exit.Value.ToString(CultureInfo.InvariantCulture)} -"
        }
        var slots = 16
        for {
            let size = 8 + slots * IntPtr.Size
            let info = Marshal.AllocHGlobal(size)
            try {
                if WindowsNative.QueryJob(job, 3, info, uint32(size), 0) != 0 {
                    let count = Marshal.ReadInt32(info, 4)
                    let pids = List[int32](count)
                    for i in 0 ... count {
                        pids.Add(int32(Marshal.ReadIntPtr(info, 8 + i * IntPtr.Size)))
                    }
                    return WindowsJobMembers.Format(exit, rootPid, pids, pid -> ObserveMember(job, pid),
                                                    () -> ActiveProcesses(job))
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

    private func ObserveMember(job SafeFileHandle, pid int32) WindowsJobMemberState {
        using let member = WindowsNative.OpenProcess(0x00101000, 0, uint32(pid)) // SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION
        if member.IsInvalid {
            return if Marshal.GetLastPInvokeError() == 87 { WindowsJobMemberState.Gone } else { WindowsJobMemberState.Unknown }
        }
        // Verify the identity using the same open handle we use for the wait.
        // The PID may have been reused outside this job since enumeration.
        if WindowsNative.IsProcessInJob(member, job, out let belongs) == 0 {
            return WindowsJobMemberState.Unknown
        }
        if belongs == 0 {
            return WindowsJobMemberState.Gone
        }
        let wait = WindowsNative.WaitForSingleObject(member, 0)
        return if wait == 0 { WindowsJobMemberState.Gone }
               else if wait == 258 { WindowsJobMemberState.Live }
               else { WindowsJobMemberState.Unknown }
    }

    internal func TryExitCode(process SafeFileHandle) int32? {
        let wait = WindowsNative.WaitForSingleObject(process, 0)
        if wait == 258 {
            return nil
        }
        if wait != 0 {
            Check(0)
        }
        Check(WindowsNative.GetExitCodeProcess(process, out let code))
        return int32(code)
    }

    internal func StartHost(info ContainmentLaunch, image ExecutableImage?) SafeFileHandle {
        // The supervisor inherits no handles, including those from concurrent probes.
        let child = Create(info, nil, nil, image)
        using let thread = SafeFileHandle(child.Thread, true)
        return SafeFileHandle(child.Process, true)
    }

    internal func StartProbe(info ContainmentLaunch, image ExecutableImage, job SafeFileHandle,
                            input SafePipeHandle, output SafePipeHandle, error SafePipeHandle) SafeFileHandle {
        let child = Create(info, job, WindowsDriverPipes(input, output, error), image)
        using let thread = SafeFileHandle(child.Thread, true)
        return SafeFileHandle(child.Process, true)
    }

    internal func CreateOwnedJob() SafeFileHandle {
        let job = WindowsNative.CreateJob(0, 0)
        try {
            if job.IsInvalid { Check(0) }
            var limits = default(WindowsJobLimits)
            limits.Basic.Flags = 0x2000 // KILL_ON_JOB_CLOSE; no breakaway flags.
            Check(WindowsNative.SetJob(job, 9, ref limits, uint32(Marshal.SizeOf[WindowsJobLimits]())))
            return job
        } catch (error Exception) {
            job.Dispose()
            rethrow
        }
    }

    internal func SuperviseAsync(pipeName string) Task[int32] {
        let (job, code) = RunSupervisor(pipeName)
        if let owned = job {
            return DrainOwnedJobAsync(owned)
        }
        return Task.FromResult(code)
    }

    private func RunSupervisor(pipeName string) (SafeFileHandle?, int32) {
        using let pipe = ContainmentSupervisor.Client(pipeName, PipeDirection.InOut)
        pipe.Connect(5000)
        using let reader = StreamReader(pipe, Encoding.UTF8, false, 4096, true)
        let writer = StreamWriter(pipe, UTF8Encoding(false), 4096, true)
        writer.AutoFlush = true
        let request = reader.ReadLine()
        if request == nil {
            return (nil, 0)
        }
        var launched = false
        var owned SafeFileHandle? = nil
        try {
            let job = CreateOwnedJob()
            owned = job
            let launch = ContainmentSupervisor.Decode(request)
            let started = WindowsDriverPipes.WithHandles[WindowsProcessInfo?](pipeName, OpenChildPipe,
                handles -> if ContainmentSupervisor.AcceptStart(reader, writer) { Create(launch, job, handles) } else { nil })
            if started == nil {
                return (nil, 0)
            }
            let child = started.Value
            launched = true
            using let thread = SafeFileHandle(child.Thread, true)
            using let process = SafeFileHandle(child.Process, true)
            if launch.Shell && WindowsNative.ResumeThread(thread) == UInt32.MaxValue { Check(0) }
            writer.WriteLine(child.Pid.ToString(CultureInfo.InvariantCulture))
            Serve(job, process, int32(child.Pid), reader, writer, launch.Shell)
            owned = nil
            return (job, 0)
        } catch (ex Exception) {
            ReportError(writer, ex)
            if launched {
                // The reply reports the command failure; the exit status reports job cleanup.
                let job = owned
                owned = nil
                return (job, 0)
            }
            return (nil, ContainmentSupervisor.PreLaunchFailure)
        } finally {
            owned?.Dispose()
        }
    }

    private func ReportError(writer StreamWriter, error Exception) {
        try {
            writer.WriteLine("error:${error.Message.Replace('\n', ' ').Replace('\r', ' ')}")
        } catch (IOException) {
        } catch (ObjectDisposedException) {
        }
    }

    internal func DrainOwnedJobAsync(job SafeFileHandle) Task[int32] {
        let clock = Stopwatch.StartNew()
        let drain = WindowsJobDrain.ConfirmAsync(
            () -> Check(WindowsNative.TerminateJob(job, 1)),
            () -> ActiveProcesses(job),
            () -> clock.Elapsed,
            interval -> Task.Delay(interval),
            TimeSpan.FromSeconds(5))
        return FinishDrainAsync(job, drain)
    }

    private async func FinishDrainAsync(job SafeFileHandle, drain Task[bool]) Task[int32] {
        using let owned = job
        try {
            let drained = await drain
            return if drained { 0 } else { 1 }
        } catch (Win32Exception) {
            return 1
        }
    }

    private func ActiveProcesses(job SafeFileHandle) uint32 {
        Check(WindowsNative.QueryJobAccounting(job, 1, out let info, uint32(Marshal.SizeOf[WindowsJobAccounting]()), 0))
        return info.ActiveProcesses
    }

    private func Serve(job SafeFileHandle, process SafeFileHandle, rootPid int32, reader StreamReader, writer StreamWriter,
                       shell bool) {
        var fallbackAttempted = false
        for {
            let command = reader.ReadLine()
            if command == nil {
                return
            }
            if command == "list" {
                writer.WriteLine(ContainmentSupervisor.HandleCommand(() -> Snapshot(job, process, rootPid)))
            } else if command == "kill" {
                writer.WriteLine(ContainmentSupervisor.HandleCommand(() -> {
                    if ActiveProcesses(job) != 0 {
                        let useFallback = shell && !fallbackAttempted && rootPid > 1 && TryExitCode(process) == nil
                        let terminated = WindowsNative.TerminateJob(job, 1)
                        let error = Marshal.GetLastPInvokeError()
                        if useFallback {
                            fallbackAttempted = true
                            // The retained root process handle prevents its PID from being reused.
                            TryTaskkill(rootPid)
                        }
                        if terminated == 0 && ActiveProcesses(job) != 0 {
                            throw Win32Exception(error)
                        }
                    }
                    return "ok"
                }))
            } else {
                throw IOException("Unknown containment supervisor request.")
            }

        }
    }

    private func TryTaskkill(pid int32) {
        try {
            let system = Environment.SystemDirectory
            let binary = Path.Combine(system, "taskkill.exe")
            let args = []string{"/PID", pid.ToString(CultureInfo.InvariantCulture), "/T", "/F"}
            let environment = []KeyValuePair[string, string?]{
                KeyValuePair[string, string?]("SystemRoot", Path.GetDirectoryName(system))}
            using let job = CreateOwnedJob()
            let child = Create(ContainmentLaunch(binary, args, system, environment), job, nil)
            using let thread = SafeFileHandle(child.Thread, true)
            using let process = SafeFileHandle(child.Process, true)
            let _ = WindowsNative.WaitForSingleObject(process, 5000)
        } catch (Win32Exception) { }
          catch (IOException) { }
    }

    private func Create(info ContainmentLaunch, job SafeFileHandle?, pipes WindowsDriverPipes?,
                        image ExecutableImage? = nil) WindowsProcessInfo {
        let allocations = List[nint]()
        var attributes nint = 0
        var attributesReady = false
        try {
            using let nullInput = if info.Shell && pipes != nil { OpenInheritedFile("NUL", true, share: 3) } else { nil }
            var startup = default(WindowsStartupInfoEx)
            startup.Size = uint32(Marshal.SizeOf[WindowsStartupInfoEx]() - IntPtr.Size)
            var flags uint32 = 0x08000400 // CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT
            var inherit = 0
            if pipes != nil || job != nil {
                let ownedJob = job ?? throw InvalidOperationException("Driver startup requires a job.")
                let count uint32 = if pipes == nil { 1 } else { 2 }
                var size nuint = 0
                let _ = WindowsNative.InitAttributes(0, count, 0, ref size)
                if size == 0 {
                    Check(0)
                }
                attributes = Allocate(nint(size), allocations)
                Check(WindowsNative.InitAttributes(attributes, count, 0, ref size))
                attributesReady = true
                let jobs = Allocate(IntPtr.Size, allocations)
                Marshal.WriteIntPtr(jobs, ownedJob.DangerousGetHandle())
                Check(WindowsNative.SetAttribute(attributes, 0, 0x0002000D, jobs, nuint(IntPtr.Size), 0, 0))
                startup.Size = uint32(Marshal.SizeOf[WindowsStartupInfoEx]())
                startup.Attributes = attributes
                flags |= 0x00080000 // EXTENDED_STARTUPINFO_PRESENT
                if pipes != nil {
                    let handles = Allocate(IntPtr.Size * 3, allocations)
                    startup.Flags = 0x100
                    startup.Input = (nullInput ?? pipes.Input).DangerousGetHandle()
                    startup.Output = pipes.Output.DangerousGetHandle()
                    startup.Error = pipes.Error.DangerousGetHandle()
                    Marshal.WriteIntPtr(handles, 0, startup.Input)
                    Marshal.WriteIntPtr(handles, IntPtr.Size, startup.Output)
                    Marshal.WriteIntPtr(handles, IntPtr.Size * 2, startup.Error)
                    Check(WindowsNative.SetAttribute(attributes, 0, 0x00020002, handles, nuint(IntPtr.Size * 3), 0, 0))
                    if info.Shell { flags |= 0x00000004 } // CREATE_SUSPENDED
                    inherit = 1
                }
            }

            let command = StringBuilder()
            AppendQuoted(command, info.FileName)
            for arg in info.Arguments {
                let _ = command.Append(' ')
                AppendQuoted(command, arg)
            }
            let variables = info.EnvironmentForSpawn()
            let names = List[string](variables.Keys)
            names.Sort(StringComparer.OrdinalIgnoreCase)
            let environment = StringBuilder()
            for name in names {
                if let value = variables[name] {
                    let _ = environment.Append(name).Append('=').Append(value).Append('\0')
                }
            }
            // StringToHGlobalUni adds the second terminator.
            let _ = environment.Append('\0')
            let file = Wide(image?.SpawnPath ?? info.FileName, allocations)
            let args = Wide(command.ToString(), allocations)
            let env = Wide(environment.ToString(), allocations)
            let cwd = Wide(info.WorkingDirectory, allocations)
            image?.VerifyUnchanged()
            // Job and handle restrictions apply before the child can execute.
            Check(WindowsNative.CreateProcess(file, args, 0, 0, inherit, flags, env, cwd, ref startup, out let child))
            GC.KeepAlive(job)
            GC.KeepAlive(pipes)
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

    private func OpenChildPipe(name string, childReads bool) SafeFileHandle -> OpenInheritedFile("\\\\.\\pipe\\$name", childReads)

    private func OpenInheritedFile(file string, childReads bool, share uint32 = 0) SafeFileHandle {
        var security = default(WindowsSecurityAttributes)
        security.Size = uint32(Marshal.SizeOf[WindowsSecurityAttributes]())
        security.Inherit = 1 // Only the dedicated, single-launch supervisor opens these.
        let path = Marshal.StringToHGlobalUni(file)
        try {
            let handle = WindowsNative.OpenFile(path, if childReads { 0x80000000U } else { 0x40000000U },
                                                share, ref security, 3, 0, 0)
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

internal enum WindowsJobMemberState {
    Gone,
    Live,
    Unknown
}

internal shared class WindowsJobMembers {
    internal func Format(exit int32?, rootPid int32, pids IReadOnlyList[int32], observe Func[int32, WindowsJobMemberState],
                         activeProcesses Func[uint32]) string {
        let result = StringBuilder(exit?.ToString(CultureInfo.InvariantCulture) ?? "-")
        var any = false
        for pid in pids {
            let state = if pid == rootPid {
                if exit == nil { WindowsJobMemberState.Live } else { WindowsJobMemberState.Gone }
            } else { observe(pid) }
            if state != WindowsJobMemberState.Gone {
                any = true
                let _ = result.Append(' ').Append(if state == WindowsJobMemberState.Unknown { "?" } else { "" })
                              .Append(pid.ToString(CultureInfo.InvariantCulture))
            }
        }
        // No visible survivors is not enough to confirm cleanup while the
        // kernel still accounts for processes we could not enumerate as live.
        return result.Append(if !any && activeProcesses() != 0 { " +" } else { " -" }).ToString()
    }
}

internal shared class WindowsJobDrain {
    internal async func ConfirmAsync(terminate Action, activeProcesses Func[uint32], elapsed Func[TimeSpan],
                                     pause Func[TimeSpan, Task], timeout TimeSpan) Task[bool] {
        if activeProcesses() == 0 {
            return true
        }
        try {
            terminate()
        } catch (Win32Exception) {
            if activeProcesses() == 0 {
                return true
            }
            rethrow
        }
        let cadence = TimeSpan.FromMilliseconds(10)
        for {
            if activeProcesses() == 0 {
                return true
            }
            let remaining = timeout - elapsed()
            if remaining <= TimeSpan.Zero {
                return false
            }
            await pause(if remaining < cadence { remaining } else { cadence })
        }
    }
}

internal class WindowsDriverPipes {
    internal let Input SafeHandle
    internal let Output SafeHandle
    internal let Error SafeHandle

    internal init(input SafeHandle, output SafeHandle, error SafeHandle) {
        Input = input
        Output = output
        Error = error
    }

    shared {
        internal func WithHandles[T](name string, connect Func[string, bool, SafeFileHandle], create Func[WindowsDriverPipes, T]) T {
            using let input = connect("$name-i", true)
            using let output = connect("$name-o", false)
            using let error = connect("$name-e", false)
            return create(WindowsDriverPipes(input, output, error))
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
internal struct WindowsJobAccounting {
    public var TotalUserTime int64
    public var TotalKernelTime int64
    public var PeriodUserTime int64
    public var PeriodKernelTime int64
    public var PageFaults uint32
    public var TotalProcesses uint32
    public var ActiveProcesses uint32
    public var TerminatedProcesses uint32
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
    @DllImport("kernel32.dll", EntryPoint: "QueryInformationJobObject", SetLastError: true)
    internal func QueryJobAccounting(job SafeFileHandle, infoClass int32, out accounting WindowsJobAccounting,
                                     size uint32, written nint) int32;
    @DllImport("kernel32.dll", EntryPoint: "TerminateJobObject", SetLastError: true)
    internal func TerminateJob(job SafeFileHandle, code uint32) int32;
    @DllImport("kernel32.dll", EntryPoint: "CreateFileW", SetLastError: true)
    internal func OpenFile(file nint, access uint32, share uint32, ref attributes WindowsSecurityAttributes,
                           disposition uint32, flags uint32, templateHandle nint) SafeFileHandle;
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
    @DllImport("kernel32.dll", EntryPoint: "ResumeThread", SetLastError: true)
    internal func ResumeThread(thread SafeFileHandle) uint32;
    @DllImport("kernel32.dll", EntryPoint: "WaitForSingleObject", SetLastError: true)
    internal func WaitForSingleObject(process SafeFileHandle, milliseconds uint32) uint32;
    @DllImport("kernel32.dll", EntryPoint: "GetExitCodeProcess", SetLastError: true)
    internal func GetExitCodeProcess(process SafeFileHandle, out code uint32) int32;
    @DllImport("kernel32.dll", EntryPoint: "OpenProcess", SetLastError: true)
    internal func OpenProcess(access uint32, inherit int32, pid uint32) SafeFileHandle;
    @DllImport("kernel32.dll", EntryPoint: "IsProcessInJob", SetLastError: true)
    internal func IsProcessInJob(process SafeFileHandle, job SafeFileHandle, out belongs int32) int32;
}
