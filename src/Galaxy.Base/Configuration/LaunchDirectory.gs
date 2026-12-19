package Galaxy.Base.Configuration

import Galaxy.Base.IO
import System
import System.IO
import System.Runtime.Versioning
import System.Security.AccessControl
import System.Security.Principal

public enum LaunchDirectoryStatus { Valid, Missing, Unsafe }

public shared class LaunchDirectory {
    public func Check(path string) LaunchDirectoryStatus {
        if !Directory.Exists(path) { return LaunchDirectoryStatus.Missing }
        try {
            let ownedAndPrivate = if OperatingSystem.IsWindows() {
                WindowsOwnedAndPrivate(path)
            } else {
                let status = UnixFilePermissions.Read(path)
                if (status.Mode & 0xF000) != 0x4000 { return LaunchDirectoryStatus.Missing }
                status.User == UnixFilePermissions.EffectiveUser() && (status.Mode & 0x3F) == 0 &&
                    (!OperatingSystem.IsMacOS() || !UnixFilePermissions.HasUnsafeDarwinDirectoryAcl(path))
            }
            return if ownedAndPrivate { LaunchDirectoryStatus.Valid } else { LaunchDirectoryStatus.Unsafe }
        } catch (IOException) {
            return if Directory.Exists(path) { LaunchDirectoryStatus.Unsafe } else { LaunchDirectoryStatus.Missing }
        } catch (UnauthorizedAccessException) {
            return LaunchDirectoryStatus.Unsafe
        }
    }

    @SupportedOSPlatform("windows")
    private func WindowsOwnedAndPrivate(path string) bool {
        using let identity = WindowsIdentity.GetCurrent()
        let security = FileSystemAclExtensions.GetAccessControl(DirectoryInfo(path),
            AccessControlSections.Owner | AccessControlSections.Access)
        let descriptor = RawSecurityDescriptor(security.GetSecurityDescriptorBinaryForm(), 0)
        let owner = descriptor.Owner
        let dacl = descriptor.DiscretionaryAcl
        if owner == nil || !owner.Equals(identity.User) || dacl == nil { return false }

        for i in 0 ... dacl.Count {
            let entry = dacl[i]
            if (entry.AceFlags & AceFlags.InheritOnly) != AceFlags.None { continue }
            if let ace = entry as QualifiedAce {
                if ace.AceQualifier != AceQualifier.AccessAllowed || ace.AccessMask == 0 { continue }
                let principal = ace.SecurityIdentifier
                if !principal.Equals(owner) && !principal.IsWellKnown(WellKnownSidType.LocalSystemSid) &&
                    !principal.IsWellKnown(WellKnownSidType.BuiltinAdministratorsSid) {
                    return false
                }
            } else {
                return false
            }
        }
        return true
    }
}
