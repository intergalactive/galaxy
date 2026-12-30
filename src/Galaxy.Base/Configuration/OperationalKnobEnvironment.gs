package Galaxy.Base.Configuration

import System
import System.Collections
import System.Runtime.InteropServices

internal shared class OperationalKnobEnvironment {
    internal const ConnectionTokenName string = "GALAXY_CONNECTION_TOKEN"
    internal let ProxyConfigurationGate object = Object()

    @DllImport("libc", EntryPoint: "getenv", CharSet: CharSet.Ansi, ExactSpelling: true)
    private func LinuxGetEnv(name string) nint;

    @DllImport("libc", EntryPoint: "unsetenv", CharSet: CharSet.Ansi, ExactSpelling: true, SetLastError: true)
    private func LinuxUnsetEnv(name string) int32;

    @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "getenv", CharSet: CharSet.Ansi, ExactSpelling: true)
    private func MacGetEnv(name string) nint;

    @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "unsetenv", CharSet: CharSet.Ansi, ExactSpelling: true, SetLastError: true)
    private func MacUnsetEnv(name string) int32;

    internal func Read(name string) string? {
        let _ = EnvironmentKnobRegistry.GetDefinition(name)
        return Environment.GetEnvironmentVariable(name)
    }

    // The live process environment for agent shells; callers filter it (08 §10.4).
    internal func ReadChildEnvironment() IDictionary -> Environment.GetEnvironmentVariables()

    internal func TakeConnectionToken() string? {
        let name = ConnectionTokenName
        let windows = OperatingSystem.IsWindows()
        var nativeToken string? = nil
        if !windows {
            let mac = OperatingSystem.IsMacOS()
            let pointer = if mac { MacGetEnv(name) } else { LinuxGetEnv(name) }
            nativeToken = Marshal.PtrToStringUTF8(pointer)
            let result = if mac { MacUnsetEnv(name) } else { LinuxUnsetEnv(name) }
            if result != 0 {
                throw InvalidOperationException("Failed to remove '$name' from the native environment (errno ${Marshal.GetLastPInvokeError()}).")
            }
        }
        // After unsetenv, a managed hit on Unix identifies a copy in the AOT cache or CoreCLR PAL.
        // An unconditional setter would populate a cold AOT cache from the entire environment.
        let managedToken = Environment.GetEnvironmentVariable(name)
        if windows || managedToken != nil {
            Environment.SetEnvironmentVariable(name, nil)
        }
        return nativeToken ?? managedToken
    }
}
