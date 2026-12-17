package ConnectionTokenProbe

import Galaxy.Base.Configuration
import System
import System.Diagnostics
import System.Runtime.InteropServices

func Main(args []string) int32 {
    let name = "GALAXY_CONNECTION_TOKEN"
    let inherited = Marshal.PtrToStringUTF8(NativeEnvironment.Get(name))
    if string.IsNullOrEmpty(inherited) {
        return Fail("The probe did not inherit a native token.")
    }
    if args.Length > 0 && args[0] == "warm" && Environment.GetEnvironmentVariable(name) != inherited {
        return Fail("The managed environment did not initially contain the injected token.")
    }
    if EnvironmentKnobRegistry.Process.TakeConnectionToken() != inherited {
        return Fail("TakeConnectionToken did not return the injected token.")
    }
    if Environment.GetEnvironmentVariable(name) != nil {
        return Fail("The managed environment still contains the token.")
    }
    if NativeEnvironment.Get(name) != IntPtr.Zero {
        return Fail("Native getenv still finds the token.")
    }

    let options = ProcessStartInfo("/bin/sh")
    options.UseShellExecute = false
    options.RedirectStandardOutput = true
    options.ArgumentList.Add("-c")
    let presence = "$" + "{" + name + "+x}"
    options.ArgumentList.Add("printf '%s' \"$" + name + "\"; test \"$presence\" != x")
    using let grandchild = Process.Start(options)!!
    let output = grandchild.StandardOutput.ReadToEnd()
    grandchild.WaitForExit()
    if output.Length > 0 || grandchild.ExitCode != 0 {
        return Fail("A shell grandchild inherited the token variable.")
    }
    return 0
}

func Fail(message string) int32 {
    Console.Error.WriteLine(message)
    return 1
}

shared class NativeEnvironment {
    @DllImport("libc", EntryPoint: "getenv", CharSet: CharSet.Ansi, ExactSpelling: true)
    private func LinuxGetEnv(name string) nint;

    @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "getenv", CharSet: CharSet.Ansi, ExactSpelling: true)
    private func MacGetEnv(name string) nint;

    public func Get(name string) nint -> if OperatingSystem.IsMacOS() { MacGetEnv(name) } else { LinuxGetEnv(name) }
}
