package Fixture.ExplicitConfig

import Galaxy.Base.Configuration
import System
import System.Collections
import System.Diagnostics
import System.Runtime.InteropServices
import System.Threading.Tasks

public class ExplicitConfigViolationsFixture {
    shared {
        @DllImport("libc", EntryPoint: "getenv")
        private func ReadNativeEnvironment(name nint) nint;
    }

    public func ReadGalaxyHome() string? {
        return Environment.GetEnvironmentVariable("GALAXY_HOME")
    }

    public func ReadFlagWithTarget() string? {
        return Environment.GetEnvironmentVariable("TOOL_SEARCH", EnvironmentVariableTarget.Process)
    }

    public func ReadAllVariables() IDictionary {
        return Environment.GetEnvironmentVariables()
    }

    public func CaptureReadAllVariablesLambda() Func[IDictionary] {
        return () -> Environment.GetEnvironmentVariables(EnvironmentVariableTarget.Process)
    }

    public func MutateProcessEnvironment() {
        Environment.SetEnvironmentVariable("GALAXY_CONNECTION_TOKEN", nil)
    }

    public func ExpandPath() string {
        return Environment.ExpandEnvironmentVariables("%GALAXY_HOME%")
    }

    public func ReadUserProfile() string {
        return Environment.GetFolderPath(Environment.SpecialFolder.UserProfile)
    }

    public func ReadAppDataWithOption() string {
        return Environment.GetFolderPath(
            Environment.SpecialFolder.ApplicationData,
            Environment.SpecialFolderOption.None
        )
    }

    public async func ReadInsideAsyncAsync() Task[string?] {
        await Task.Yield()
        return Environment.GetEnvironmentVariable("GALAXY_HOME")
    }

    public func CaptureGetEnvironmentVariableDelegate() Func[string, string?] {
        return Environment.GetEnvironmentVariable
    }

    public func ReadProcessStartInfoEnvironment() string? {
        let info = ProcessStartInfo()
        return info.Environment["GALAXY_HOME"]
    }

    public func ReadProcessStartInfoEnvironmentVariables() string? {
        let info = ProcessStartInfo()
        return info.EnvironmentVariables["TOOL_SEARCH"]
    }

    public func ReadAllowedKnob() string? {
        return EnvironmentKnobRegistry.Process.ReadProcessLogFile()
    }

    public func ReadThreadId() int32 {
        return Environment.CurrentManagedThreadId
    }
}
