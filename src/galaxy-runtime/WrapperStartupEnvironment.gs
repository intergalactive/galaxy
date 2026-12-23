package Galaxy.Runtime.Host

import Galaxy.Base.Configuration
import Galaxy.Base.IO
import Galaxy.Base.Strings
import System
import System.IO
import System.Threading

internal enum StartupEnvironmentFailure {
    Rejected, MissingRemovalList, MissingValues, InvalidName, InvalidValue
}

internal shared class WrapperStartupEnvironment {
    internal func Start(configuration LaunchConfiguration, stderr TextWriter?)
                        (StartupTempDirectory?, StartupEnvironmentFailure?) {
        var temp StartupTempDirectory? = nil
        try {
            temp = StartupTempDirectory(configuration.DataDirectory!!)
            let changes = WrapperProbe.ResolveStartupEnvironment(configuration, temp.Path)
            let (failure, _) = Apply(changes, OperationalKnobEnvironment.WriteStartupVariable, stderr)
            if failure == nil { return (temp, nil) }
            temp.Dispose()
            return (nil, failure)
        } catch (Exception) {
            temp?.Dispose()
            return (nil, StartupEnvironmentFailure.Rejected)
        }
    }

    internal func Resolve(configuration LaunchConfiguration, tempDirectory string) StartupEnvironmentChanges ->
        StandaloneStartupEnvironment.Resolve(configuration.ConfigSources, tempDirectory)

    internal func Apply(changes StartupEnvironmentChanges?, write Action[string, string?],
                        stderr TextWriter?) (StartupEnvironmentFailure?, Thread?) {
        if changes == nil { return (StartupEnvironmentFailure.Rejected, nil) }
        guard let remove = changes.Remove else { return (StartupEnvironmentFailure.MissingRemovalList, nil) }
        guard let values = changes.Values else { return (StartupEnvironmentFailure.MissingValues, nil) }
        for name in remove {
            if !ValidName(name) { return (StartupEnvironmentFailure.InvalidName, nil) }
        }
        for entry in values {
            if !ValidName(entry.Key) { return (StartupEnvironmentFailure.InvalidName, nil) }
            if entry.Value == nil || entry.Value.Contains('\0') { return (StartupEnvironmentFailure.InvalidValue, nil) }
        }

        try {
            lock OperationalKnobEnvironment.ProxyConfigurationGate {
                for name in remove { write(name, nil) }
                for entry in values { write(entry.Key, entry.Value) }
            }
        } catch (Exception) {
            return (StartupEnvironmentFailure.Rejected, nil)
        }
        if let proxy = changes.AppliedProxyForLog {
            let configured = if values.TryGetValue("HTTPS_PROXY", out let value) { value } else { nil }
            return (nil, WrapperDiagnostic.QueueAppliedProxy(proxy, configured, stderr))
        }
        return (nil, nil)
    }

    private func ValidName(name string?) bool ->
        name != nil && name.Length != 0 && !name.Contains('=') && !name.Contains('\0')

    internal func Diagnostic(failure StartupEnvironmentFailure) WrapperDiagnostic ->
        WrapperDiagnostic("S01-009", "reason", InterfaceStrings.Format("S01-028", int32(failure)))
}
