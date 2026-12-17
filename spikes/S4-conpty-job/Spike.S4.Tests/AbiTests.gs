package Spike.S4.Tests

import Spike.S4.ConPtyJob
import System
import System.Reflection
import System.Runtime.CompilerServices
import System.Runtime.InteropServices
import Xunit

public class AbiTests {
    private func Layout[T](size int32, fields []string, offsets []int32) {
        Assert.Equal(8, IntPtr.Size)
        Assert.False(RuntimeHelpers.IsReferenceOrContainsReferences[T]())
        Assert.Equal(size, Marshal.SizeOf[T]())
        Assert.Equal(fields.Length, offsets.Length)
        for i in 0 ... fields.Length {
            Assert.Equal(nint(offsets[i]), Marshal.OffsetOf[T](fields[i]))
        }
    }

    @Fact
    public func CoordAndPipeSecurityHaveWin64Layout() {
        Layout[Coord](4, []string{"X", "Y"}, []int32{0, 2})
        Assert.Equal((40U << 16) | 120U, Unsafe.BitCast[Coord, uint32](WindowsStartup.Size(120, 40)))
        Assert.Equal((31U << 16) | 97U, Unsafe.BitCast[Coord, uint32](WindowsStartup.Size(97, 31)))
        Layout[SecurityAttributes](24, []string{"Length", "SecurityDescriptor", "InheritHandle"}, []int32{0, 8, 16})
    }

    @Fact
    public func ConPtyStartupOptsOutOfDuplicatingRedirectedHostStreams() {
        let startup = WindowsStartup.StartupInfo(IntPtr(42))
        Assert.Equal(112U, startup.StartupInfo.Cb)
        Assert.Equal(IntPtr(42), startup.AttributeList)
        Assert.Equal(0x100U, startup.StartupInfo.Flags)
        Assert.Equal(IntPtr(-1), startup.StartupInfo.StdInput)
        Assert.Equal(IntPtr(-1), startup.StartupInfo.StdOutput)
        Assert.Equal(IntPtr(-1), startup.StartupInfo.StdError)
    }

    @Fact
    public func StartupAndProcessInformationHaveWin64Layout() {
        Layout[StartupInfoW](104, []string{
            "Cb", "Reserved", "Desktop", "Title", "X", "Y", "XSize", "YSize", "XCountChars", "YCountChars",
            "FillAttribute", "Flags", "ShowWindow", "CbReserved2", "LpReserved2", "StdInput", "StdOutput", "StdError"
        }, []int32{0, 8, 16, 24, 32, 36, 40, 44, 48, 52, 56, 60, 64, 66, 72, 80, 88, 96})
        Layout[StartupInfoExW](112, []string{"StartupInfo", "AttributeList"}, []int32{0, 104})
        Layout[ProcessInformation](24, []string{
            "ProcessHandle", "ThreadHandle", "ProcessId", "ThreadId"
        }, []int32{0, 8, 16, 20})
    }

    @Fact
    public func ExtendedJobLimitsAndNestedRecordsHaveWin64Layout() {
        Layout[JobObjectBasicLimitInformation](64, []string{
            "PerProcessUserTimeLimit", "PerJobUserTimeLimit", "LimitFlags", "MinimumWorkingSetSize",
            "MaximumWorkingSetSize", "ActiveProcessLimit", "Affinity", "PriorityClass", "SchedulingClass"
        }, []int32{0, 8, 16, 24, 32, 40, 48, 56, 60})
        Layout[IoCounters](48, []string{
            "ReadOperationCount", "WriteOperationCount", "OtherOperationCount",
            "ReadTransferCount", "WriteTransferCount", "OtherTransferCount"
        }, []int32{0, 8, 16, 24, 32, 40})
        Layout[JobObjectExtendedLimitInformation](144, []string{
            "BasicLimitInformation", "IoInfo", "ProcessMemoryLimit", "JobMemoryLimit",
            "PeakProcessMemoryUsed", "PeakJobMemoryUsed"
        }, []int32{0, 64, 112, 120, 128, 136})
    }

    @Fact
    public func LibraryImportPreservesByValueCoordAndByRefStartupStructures() {
        let native = typeof(Coord).Assembly.GetType("Spike.S4.ConPtyJob.Native", true)!!
        let flags = BindingFlags.Static | BindingFlags.NonPublic
        for name in []string{"CreatePseudoConsole", "ResizePseudoConsole", "CreateProcessW"} {
            let wrapper = native.GetMethod(name, flags)!!
            Assert.NotNull(wrapper.GetMethodBody())
            let stub = native.GetMethod("<${name}>g__PInvoke|0_0", flags)!!
            let binding = stub.GetCustomAttribute[DllImportAttribute]()
            Assert.Equal("kernel32.dll", binding.Value)
            Assert.Equal(name, binding.EntryPoint)
            Assert.Equal(CallingConvention.Winapi, binding.CallingConvention)
            Assert.True(binding.ExactSpelling)
            let parameters = stub.GetParameters()
            if name == "CreatePseudoConsole" {
                Assert.False(binding.SetLastError)
                Assert.Equal(typeof(Coord), parameters[0].ParameterType)
                Assert.Equal(typeof(IntPtr).MakeByRefType(), parameters[4].ParameterType)
            } else if name == "ResizePseudoConsole" {
                Assert.False(binding.SetLastError)
                Assert.Equal(typeof(IntPtr), parameters[0].ParameterType)
                Assert.Equal(typeof(Coord), parameters[1].ParameterType)
            } else {
                Assert.True(binding.SetLastError)
                Assert.Equal(typeof(StartupInfoExW).MakeByRefType(), parameters[8].ParameterType)
                Assert.Equal(typeof(ProcessInformation).MakeByRefType(), parameters[9].ParameterType)
            }
        }
    }
}
