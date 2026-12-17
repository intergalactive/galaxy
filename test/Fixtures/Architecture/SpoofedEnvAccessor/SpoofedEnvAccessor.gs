package Galaxy.Base.Configuration

import System

// Deliberately mimics the allowed accessor type name in a non-Galaxy.Base assembly
// to verify the explicit-configuration guard checks assembly identity as well as type name.
public class EnvironmentKnobRegistry {
    private class ProcessEnvironmentSource {
        public func Read(name string) string? {
            return Environment.GetEnvironmentVariable(name)
        }
    }
}
