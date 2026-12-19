package Galaxy.Base.Configuration

import System
import System.Diagnostics
import System.Collections
import System.Runtime.InteropServices

// An accessor-shaped type in a different assembly is not trusted.
public shared class OperationalKnobEnvironment {
    @DllImport("libc", EntryPoint: "getenv")
    private func ReadNativeEnvironment(name nint) nint;

    public func Read(name string) string? -> Environment.GetEnvironmentVariable(name)
    public func Capture() Func[string, string?] -> Environment.GetEnvironmentVariable
    public func CaptureReadAll() Func[IDictionary] -> () -> Environment.GetEnvironmentVariables(EnvironmentVariableTarget.Process)
    public func Mutate() -> Environment.SetEnvironmentVariable("GALAXY_CONNECTION_TOKEN", nil)
    public func Profile() string -> Environment.GetFolderPath(Environment.SpecialFolder.UserProfile)
    public func Flag() string? -> ProcessStartInfo().Environment["TOOL_SEARCH"]
    public func LegacyFlag() string? -> ProcessStartInfo().EnvironmentVariables["TOOL_SEARCH"]
    public func Safe() int32 -> Environment.CurrentManagedThreadId
}
