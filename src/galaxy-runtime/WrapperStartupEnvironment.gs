package Galaxy.Runtime.Host

import Galaxy.Base.Configuration
import Galaxy.Base.IO
import Galaxy.Base.Strings
import System
import System.Collections.Generic
import System.IO
import System.Threading

internal enum StartupEnvironmentFailure {
    Rejected, MissingRemovalList, MissingValues, InvalidName, InvalidValue
}

internal shared class WrapperStartupEnvironment {
    internal func Start(configuration LaunchConfiguration, stderr TextWriter?)
                        (StartupTempDirectory?, IReadOnlyDictionary[string, string?]?, StartupEnvironmentFailure?) {
        var temp StartupTempDirectory? = nil
        try {
            temp = StartupTempDirectory(configuration.DataDirectory!!)
            let changes = WrapperProbe.ResolveStartupEnvironment(configuration, temp.Path)
            let (overlay, failure, _) = Prepare(changes, stderr, OperatingSystem.IsWindows())
            if failure == nil { return (temp, overlay, nil) }
            temp.Dispose()
            return (nil, nil, failure)
        } catch (Exception) {
            temp?.Dispose()
            return (nil, nil, StartupEnvironmentFailure.Rejected)
        }
    }

    internal func Resolve(configuration LaunchConfiguration, tempDirectory string) StartupEnvironmentChanges ->
        StandaloneStartupEnvironment.Resolve(configuration.ConfigSources, tempDirectory)

    internal func Prepare(changes StartupEnvironmentChanges?, stderr TextWriter?, windows bool)
                         (IReadOnlyDictionary[string, string?]?, StartupEnvironmentFailure?, Thread?) {
        if changes == nil { return (nil, StartupEnvironmentFailure.Rejected, nil) }
        guard let remove = changes.Remove else { return (nil, StartupEnvironmentFailure.MissingRemovalList, nil) }
        guard let values = changes.Values else { return (nil, StartupEnvironmentFailure.MissingValues, nil) }
        for name in remove {
            if !ValidName(name) { return (nil, StartupEnvironmentFailure.InvalidName, nil) }
        }
        for entry in values {
            if !ValidName(entry.Key) { return (nil, StartupEnvironmentFailure.InvalidName, nil) }
            if entry.Value == nil || entry.Value.Contains('\0') { return (nil, StartupEnvironmentFailure.InvalidValue, nil) }
        }

        let overlay = changes.CreateOverlay(windows)
        if let proxy = changes.AppliedProxyForLog {
            let configured = if values.TryGetValue("HTTPS_PROXY", out let value) { value } else { nil }
            return (overlay, nil, WrapperDiagnostic.QueueAppliedProxy(proxy, configured, stderr))
        }
        return (overlay, nil, nil)
    }

    private func ValidName(name string?) bool ->
        name != nil && name.Length != 0 && !name.Contains('=') && !name.Contains('\0')

    internal func Diagnostic(failure StartupEnvironmentFailure) WrapperDiagnostic ->
        WrapperDiagnostic("S01-009", "reason", InterfaceStrings.Format("S01-028", int32(failure)))
}
