package Galaxy.Spikes.S5.Keychain

import System

public shared class KeychainFactory {
    public func CreateOsBackend() IKeychainBackend {
        if OperatingSystem.IsLinux() {
            return LinuxLibSecretBackend()
        }
        if OperatingSystem.IsMacOS() {
            return MacOsSecurityBackend()
        }
        if OperatingSystem.IsWindows() {
            return WindowsCredManagerBackend()
        }
        return UnsupportedOsKeychainBackend()
    }
}

internal class UnsupportedOsKeychainBackend : IKeychainBackend {
    public prop Name string -> "unsupported-os"
    public func Probe() KeychainResult -> KeychainResult.Unavailable("No OS keychain backend is supported on this platform.")
    public func Put(service string, account string, secret string) KeychainResult -> Probe()
    public func Get(service string, account string) KeychainResult -> Probe()
    public func Delete(service string, account string) KeychainResult -> Probe()
}
