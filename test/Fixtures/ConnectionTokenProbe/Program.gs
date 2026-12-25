package ConnectionTokenProbe

import Galaxy.Base.Configuration
import Galaxy.Base.IO
import Galaxy.Base.Processes
import System
import System.Collections.Generic
import System.Diagnostics
import System.Runtime.InteropServices
import System.Threading

func Main(args []string) int32 {
    if args.Length == 2 && args[0] == "startup-environment" { return ProbeStartupEnvironment(args[1]) }
    let name = "GALAXY_CONNECTION_TOKEN"
    let sentinel = "ANTHROPIC_API_KEY"
    let original = "synthetic-inherited-marker"
    let mode = if args.Length == 1 { args[0] } else { "" }
    if mode != "cold" && mode != "jit-startup" && mode != "warm" && mode != "warm-managed-only" {
        return Fail("Expected a token probe mode.")
    }
    let warm = mode != "cold"
    let inherited = Marshal.PtrToStringUTF8(NativeEnvironment.Get(name))
    if string.IsNullOrEmpty(inherited) {
        return Fail("The probe did not inherit a native token.")
    }
    if mode == "warm" || mode == "warm-managed-only" {
        let snapshot = Environment.GetEnvironmentVariables()
        if !Object.Equals(snapshot[name], inherited) || !Object.Equals(snapshot[sentinel], original) {
            return Fail("The managed snapshot did not contain both probe variables.")
        }
    }
    // Cold AOT follows native changes; an initialized AOT cache or the JIT PAL does not.
    let before = "synthetic-before-take-marker"
    if NativeEnvironment.Set(sentinel, before) != 0 ||
       Environment.GetEnvironmentVariable(sentinel) != (if warm { original } else { before }) {
        return Fail("Unexpected managed cache state before token consumption.")
    }
    var expected = inherited
    if mode == "warm" {
        let replacement = "synthetic-native-replacement-token"
        if NativeEnvironment.Set(name, replacement) != 0 ||
           Marshal.PtrToStringUTF8(NativeEnvironment.Get(name)) != replacement ||
           Environment.GetEnvironmentVariable(name) != inherited {
            return Fail("The native and managed tokens did not differ before consumption.")
        }
        expected = replacement
    } else if mode == "warm-managed-only" {
        if NativeEnvironment.Unset(name) != 0 || NativeEnvironment.Get(name) != IntPtr.Zero ||
           Environment.GetEnvironmentVariable(name) != inherited {
            return Fail("The token was not retained exclusively in the managed cache.")
        }
    }
    if EnvironmentKnobRegistry.Process.TakeConnectionToken() != expected {
        return Fail("TakeConnectionToken did not return the expected token.")
    }
    if Environment.GetEnvironmentVariable(name) != nil {
        return Fail("The managed environment still contains the token.")
    }
    if NativeEnvironment.Get(name) != IntPtr.Zero {
        return Fail("Native getenv still finds the token.")
    }
    let after = "synthetic-after-take-marker"
    if NativeEnvironment.Set(sentinel, after) != 0 ||
       Environment.GetEnvironmentVariable(sentinel) != (if warm { original } else { after }) {
        return Fail("Unexpected managed cache state after token consumption.")
    }

    let options = ProcessStartInfo("/bin/sh")
    options.UseShellExecute = false
    options.RedirectStandardOutput = true
    options.ArgumentList.Add("-c")
    let presence = "$" + "{" + name + "+x}"
    options.ArgumentList.Add("printf '%s' \"$" + name + "\"; test \"$presence\" != x")
    using let grandchild = Process.Start(options)!!
    if !grandchild.WaitForExit(30000) {
        grandchild.Kill(true)
        return Fail("The shell probe did not exit.")
    }
    let output = grandchild.StandardOutput.ReadToEnd()
    if output.Length > 0 || grandchild.ExitCode != 0 {
        return Fail("A shell grandchild inherited the token variable.")
    }
    return 0
}

func ProbeStartupEnvironment(source string) int32 {
    let blank = "https_proxy"
    if Environment.GetEnvironmentVariable(blank) != " \t" || Marshal.PtrToStringUTF8(NativeEnvironment.Get(blank)) != " \t" {
        return Fail("The probe did not inherit the blank proxy in both environments.")
    }
    using let temp = StartupTempDirectory(source)
    let changes = StandaloneStartupEnvironment.Resolve([]string{source}, temp.Path)
    let overlay = changes.CreateOverlay(false)
    let args = List[string]{"-c"}
    let dollar = "$"
    args.Add("test \"${dollar}{https_proxy+x}\" != x && test \"${dollar}HTTP_PROXY\" = \"${dollar}1\" && " +
        "test \"${dollar}HTTPS_PROXY\" = \"${dollar}2\" && test \"${dollar}GALAXY_PROXY_KERBEROS_SPN\" = \"${dollar}3\" && " +
        "test \"${dollar}TMPDIR\" = \"${dollar}4\" && test -d \"${dollar}TMPDIR\" && " +
        "test \"${dollar}GALAXY_STARTUP_UNRELATED\" = launch-time")
    args.AddRange([]string{"startup-environment", "http://proxy.test:8080", "http://proxy.test:8080", "HTTP@proxy.test", temp.Path})
    let launch = ContainmentLaunch.ForStandaloneSupervisor("/bin/sh", args, overlay)
    if Environment.GetEnvironmentVariable(blank) != " \t" || Marshal.PtrToStringUTF8(NativeEnvironment.Get(blank)) != " \t" {
        return Fail("Startup changed the parent environment.")
    }
    Environment.SetEnvironmentVariable("GALAXY_STARTUP_UNRELATED", "launch-time")
    using let child = SupervisorHost.Start(ContainmentSupervisor.PrepareHost(launch, "startup-environment-probe"))
    using let deadline = CancellationTokenSource(TimeSpan.FromSeconds(30))
    let code = child.WaitForExitCodeAsync(deadline.Token).GetAwaiter().GetResult()
    return if code == 0 { 0 } else { Fail("A child inherited an incorrect startup environment.") }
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

    @DllImport("libc", EntryPoint: "setenv", CharSet: CharSet.Ansi, ExactSpelling: true)
    private func LinuxSetEnv(name string, value string, overwrite int32) int32;

    @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "setenv", CharSet: CharSet.Ansi, ExactSpelling: true)
    private func MacSetEnv(name string, value string, overwrite int32) int32;

    @DllImport("libc", EntryPoint: "unsetenv", CharSet: CharSet.Ansi, ExactSpelling: true)
    private func LinuxUnsetEnv(name string) int32;

    @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "unsetenv", CharSet: CharSet.Ansi, ExactSpelling: true)
    private func MacUnsetEnv(name string) int32;

    public func Get(name string) nint -> if OperatingSystem.IsMacOS() { MacGetEnv(name) } else { LinuxGetEnv(name) }

    public func Set(name string, value string) int32 ->
        if OperatingSystem.IsMacOS() { MacSetEnv(name, value, 1) } else { LinuxSetEnv(name, value, 1) }

    public func Unset(name string) int32 ->
        if OperatingSystem.IsMacOS() { MacUnsetEnv(name) } else { LinuxUnsetEnv(name) }
}
