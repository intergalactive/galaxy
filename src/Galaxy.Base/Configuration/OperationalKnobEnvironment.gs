package Galaxy.Base.Configuration

import Galaxy.Base.Concurrency
import System
import System.Runtime.InteropServices

internal interface IRedactionEnvironmentSink {
    func RegisterSecretValue(value string);
}

internal shared class OperationalKnobEnvironment {
    internal const ConnectionTokenName string = "GALAXY_CONNECTION_TOKEN"
    private let redactionSink SetOnce[IRedactionEnvironmentSink] = SetOnce[IRedactionEnvironmentSink]()

    @DllImport("libc", EntryPoint: "getenv", CharSet: CharSet.Ansi, ExactSpelling: true)
    private func LinuxGetEnv(name string) nint;

    @DllImport("libc", EntryPoint: "unsetenv", CharSet: CharSet.Ansi, ExactSpelling: true, SetLastError: true)
    private func LinuxUnsetEnv(name string) int32;

    @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "getenv", CharSet: CharSet.Ansi, ExactSpelling: true)
    private func MacGetEnv(name string) nint;

    @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "unsetenv", CharSet: CharSet.Ansi, ExactSpelling: true, SetLastError: true)
    private func MacUnsetEnv(name string) int32;

    @DllImport("libc", EntryPoint: "setenv", CharSet: CharSet.Ansi, ExactSpelling: true)
    private func LinuxSetEnv(name string, value string, overwrite int32) int32;

    @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "setenv", CharSet: CharSet.Ansi, ExactSpelling: true)
    private func MacSetEnv(name string, value string, overwrite int32) int32;

    internal func ReadStartupVariable(name string) string? -> Environment.GetEnvironmentVariable(name)

    internal func WriteStartupVariable(name string, value string?) {
        Environment.SetEnvironmentVariable(name, value)
        if OperatingSystem.IsWindows() { return }
        // Unix native children must see the same changes as the managed host snapshot.
        let mac = OperatingSystem.IsMacOS()
        let result = if value == nil { if mac { MacUnsetEnv(name) } else { LinuxUnsetEnv(name) } }
            else { if mac { MacSetEnv(name, value, 1) } else { LinuxSetEnv(name, value, 1) } }
        if result != 0 { throw InvalidOperationException() }
    }

    internal func Read(name string) string? {
        let _ = EnvironmentKnobRegistry.GetDefinition(name)
        return Environment.GetEnvironmentVariable(name)
    }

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

    internal func TryRegisterRedactionSink(sink IRedactionEnvironmentSink) bool {
        ArgumentNullException.ThrowIfNull(sink)
        return redactionSink.TrySet(sink)
    }

    internal func TriggerRedactionRefresh() {
        if !redactionSink.TryGet(out let sink) {
            return
        }
        for name in []string{
            "GALAXY_PROVIDER_API_KEY", "GALAXY_PROVIDER_API_KEY_COMMAND", "GALAXY_PROVIDER_BEARER_TOKEN",
            "GALAXY_PROVIDER_HEADERS", "ANTHROPIC_API_KEY", "OPENAI_API_KEY", "OPENAI_BASE_URL",
            "AZURE_OPENAI_API_KEY", "AZURE_OPENAI_API_ENDPOINT", "AZURE_OPENAI_KEY_VAULT_URI",
            "AZURE_OPENAI_KEY_VAULT_SECRET_NAME", "GITHUB_TOKEN", "GH_TOKEN", "GITHUB_PERSONAL_ACCESS_TOKEN",
            "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN"
        } {
            if let value = Environment.GetEnvironmentVariable(name) {
                if value.Length != 0 {
                    sink.RegisterSecretValue(value)
                }
            }
        }
    }
}
