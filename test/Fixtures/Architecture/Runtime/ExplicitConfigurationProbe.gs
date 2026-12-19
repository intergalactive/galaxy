package Galaxy.Base.Configuration

import System
import System.Diagnostics

// An accessor-shaped type in a different assembly is not trusted.
public shared class OperationalKnobEnvironment {
    public func Read() string? -> Environment.GetEnvironmentVariable("GALAXY_HOME")
    public func Capture() Func[string, string?] -> Environment.GetEnvironmentVariable
    public func Profile() string -> Environment.GetFolderPath(Environment.SpecialFolder.UserProfile)
    public func Flag() string? -> ProcessStartInfo().Environment["TOOL_SEARCH"]
    public func LegacyFlag() string? -> ProcessStartInfo().EnvironmentVariables["TOOL_SEARCH"]
    public func Safe() int32 -> Environment.CurrentManagedThreadId
}
