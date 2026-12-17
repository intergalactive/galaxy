package Galaxy.Testing.Common

import System
import Xunit

@Flags
public enum TestOs {
    Linux = 1,
    MacOS = 2,
    Windows = 4,
    Unix = 3,
    All = 7
}

public shared class TestOsFilter {
    public func IsCurrentOsIncluded(platforms TestOs) bool {
        if OperatingSystem.IsLinux() {
            return (platforms & TestOs.Linux) != TestOs(0)
        }
        if OperatingSystem.IsMacOS() {
            return (platforms & TestOs.MacOS) != TestOs(0)
        }
        if OperatingSystem.IsWindows() {
            return (platforms & TestOs.Windows) != TestOs(0)
        }
        return false
    }

    public func ValidateAndFormatSkipReason(platforms TestOs, skipReason string) string {
        if platforms == TestOs(0) {
            throw ArgumentOutOfRangeException("platforms", "At least one target OS must be specified.")
        }
        if string.IsNullOrWhiteSpace(skipReason) {
            throw ArgumentException("OS-gated tests require a non-empty skip reason.", "skipReason")
        }
        return "[os-gated:$platforms] ${skipReason.Trim()}"
    }
}

@AttributeUsage(AttributeTargets.Method, AllowMultiple = false)
public class OsFactAttribute : FactAttribute {
    public prop Platforms TestOs
    public prop SkipReason string

    public init(platforms TestOs, skipReason string) {
        let formatted = TestOsFilter.ValidateAndFormatSkipReason(platforms, skipReason)
        Platforms = platforms
        SkipReason = skipReason.Trim()
        if !TestOsFilter.IsCurrentOsIncluded(platforms) {
            Skip = formatted
        }
    }
}

@AttributeUsage(AttributeTargets.Method, AllowMultiple = false)
public class OsTheoryAttribute : TheoryAttribute {
    public prop Platforms TestOs
    public prop SkipReason string

    public init(platforms TestOs, skipReason string) {
        let formatted = TestOsFilter.ValidateAndFormatSkipReason(platforms, skipReason)
        Platforms = platforms
        SkipReason = skipReason.Trim()
        if !TestOsFilter.IsCurrentOsIncluded(platforms) {
            Skip = formatted
        }
    }
}
