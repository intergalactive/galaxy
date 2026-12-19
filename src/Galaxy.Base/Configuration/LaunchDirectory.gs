package Galaxy.Base.Configuration

import Galaxy.Base.IO
import System
import System.IO
import System.Security.AccessControl
import System.Security.Principal

public enum LaunchDirectoryStatus { Valid, Missing, Unsafe }

public shared class LaunchDirectory {
    public func Check(path string) LaunchDirectoryStatus {
        if !Directory.Exists(path) { return LaunchDirectoryStatus.Missing }
        try {
            let ownedAndPrivate = if OperatingSystem.IsWindows() {
                using let identity = WindowsIdentity.GetCurrent()
                let owner = FileSystemAclExtensions.GetAccessControl(DirectoryInfo(path), AccessControlSections.Owner)
                    .GetOwner(typeof(SecurityIdentifier))
                owner != nil && owner.Equals(identity.User)
            } else {
                let status = UnixFilePermissions.Read(path)
                if (status.Mode & 0xF000) != 0x4000 { return LaunchDirectoryStatus.Missing }
                status.User == UnixFilePermissions.EffectiveUser() && (status.Mode & 0x3F) == 0
            }
            return if ownedAndPrivate { LaunchDirectoryStatus.Valid } else { LaunchDirectoryStatus.Unsafe }
        } catch (IOException) {
            return if Directory.Exists(path) { LaunchDirectoryStatus.Unsafe } else { LaunchDirectoryStatus.Missing }
        } catch (UnauthorizedAccessException) {
            return LaunchDirectoryStatus.Unsafe
        }
    }
}
