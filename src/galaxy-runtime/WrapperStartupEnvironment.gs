package Galaxy.Runtime.Host

import Galaxy.Base.Configuration
import Galaxy.Base.Strings
import System
import System.IO
import System.Security.AccessControl
import System.Security.Principal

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
            let failure = Apply(changes, OperationalKnobEnvironment.WriteStartupVariable, stderr)
            if failure == nil { return (temp, nil) }
            temp.Dispose()
            return (nil, failure)
        } catch (Exception) {
            temp?.Dispose()
            return (nil, StartupEnvironmentFailure.Rejected)
        }
    }

    internal func Resolve(configuration LaunchConfiguration, tempDirectory string) StartupEnvironmentChanges ->
        StandaloneStartupEnvironment.Resolve(configuration.ConfigSources, tempDirectory,
            OperationalKnobEnvironment.ReadStartupVariable)

    internal func Apply(changes StartupEnvironmentChanges?, write Action[string, string?],
                        stderr TextWriter?) StartupEnvironmentFailure? {
        if changes == nil { return StartupEnvironmentFailure.Rejected }
        guard let remove = changes.Remove else { return StartupEnvironmentFailure.MissingRemovalList }
        guard let values = changes.Values else { return StartupEnvironmentFailure.MissingValues }
        for name in remove {
            if !ValidName(name) { return StartupEnvironmentFailure.InvalidName }
        }
        for entry in values {
            if !ValidName(entry.Key) { return StartupEnvironmentFailure.InvalidName }
            if entry.Value == nil || entry.Value.Contains('\0') { return StartupEnvironmentFailure.InvalidValue }
        }

        try {
            for name in remove { write(name, nil) }
            for entry in values { write(entry.Key, entry.Value) }
        } catch (Exception) {
            return StartupEnvironmentFailure.Rejected
        }
        if let proxy = changes.AppliedProxyForLog {
            WrapperDiagnostic.ReportAppliedProxy(proxy, stderr)
        }
        return nil
    }

    private func ValidName(name string?) bool ->
        name != nil && name.Length != 0 && !name.Contains('=') && !name.Contains('\0')

    internal func Diagnostic(failure StartupEnvironmentFailure) WrapperDiagnostic ->
        WrapperDiagnostic("S01-009", "reason", InterfaceStrings.Format("S01-028", int32(failure)))
}

internal sealed class StartupTempDirectory : IDisposable {
    internal let Path string

    internal init(parent string) {
        Path = System.IO.Path.Combine(parent, "tmp-${Guid.NewGuid():N}")
        if OperatingSystem.IsWindows() {
            using let identity = WindowsIdentity.GetCurrent()
            let owner = identity.User!!
            let security = DirectorySecurity()
            security.SetOwner(owner)
            security.SetAccessRuleProtection(true, false)
            for principal in []SecurityIdentifier{owner, SecurityIdentifier(WellKnownSidType.LocalSystemSid, nil),
                SecurityIdentifier(WellKnownSidType.BuiltinAdministratorsSid, nil)} {
                security.AddAccessRule(FileSystemAccessRule(principal, FileSystemRights.FullControl,
                    InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit, PropagationFlags.None, AccessControlType.Allow))
            }
            let _ = FileSystemAclExtensions.CreateDirectory(security, Path)
        } else {
            let ownerOnly = UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute
            let _ = Directory.CreateDirectory(Path, ownerOnly)
            try { File.SetUnixFileMode(Path, ownerOnly) }
            catch (Exception) {
                Dispose()
                rethrow
            }
        }
    }

    public func Dispose() {
        try { Directory.Delete(Path, false) }
        catch (error Exception) when (error is IOException or UnauthorizedAccessException) { }
    }
}
