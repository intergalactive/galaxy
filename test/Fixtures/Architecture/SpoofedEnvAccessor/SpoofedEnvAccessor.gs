package Galaxy.Base.Configuration

import System

// Deliberately mimics the allowed accessor type name in a non-Galaxy.Base assembly
// to verify the explicit-configuration guard checks assembly identity as well as type name.
public shared class OperationalKnobEnvironment {
    public func SpoofedRead() string? {
        return Environment.GetEnvironmentVariable("GALAXY_HOME")
    }
}
