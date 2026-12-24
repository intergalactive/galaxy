package Galaxy.Runtime.Core

import Galaxy.Base.Configuration
import System
import System.Collections.Generic
import System.Globalization
import System.Net

internal sealed class NetworkAdmission {
    private let hosts HashSet[(string, int32)] = HashSet[(string, int32)]()
    internal let Offline bool

    internal init(launch LaunchConfiguration) {
        Offline = launch.Offline
        for rule in launch.OfflineAllowedHosts {
            if TryParseRule(rule, out let host, out let port) {
                let _ = hosts.Add((host, port))
            }
        }
    }

    internal func Demand(target Uri) {
        if let host = RefusedHost(target) { throw OfflineRequestRefusal(host) }
    }

    internal func RefusedHost(target Uri) string? {
        if !Offline { return nil }
        let host = Normalize(target.IdnHost)
        return if !IsLoopback(host) && !hosts.Contains((host, -1)) && !hosts.Contains((host, target.Port)) {
            host
        } else { nil }
    }

    shared {
        internal func IsLoopback(host string) bool {
            if string.Equals(host, "localhost", StringComparison.OrdinalIgnoreCase) { return true }
            if !IPAddress.TryParse(host.Trim('[', ']'), out let address) { return false }
            return IsLoopbackAddress(address)
        }

        internal func IsLoopbackAddress(address IPAddress) bool ->
            IPAddress.IsLoopback(if address.IsIPv4MappedToIPv6 { address.MapToIPv4() } else { address })

        internal func Normalize(host string) string {
            let bare = host.Trim('[', ']').TrimEnd('.')
            if IPAddress.TryParse(bare, out let address) {
                return (if address.IsIPv4MappedToIPv6 { address.MapToIPv4() } else { address }).ToString()
            }
            return IdnMapping().GetAscii(bare).ToLowerInvariant()
        }

        internal func TryParseRule(rule string, out host string, out port int32) bool {
            host = ""
            port = -1
            let text = rule.Trim()
            if IPAddress.TryParse(text.Trim('[', ']'), out let address) {
                host = Normalize(address.ToString())
                return true
            }
            if text.IndexOfAny([]char{'/', '\\', '@', '?', '#', '%'}) >= 0 ||
                !Uri.TryCreate("http://$text/", UriKind.Absolute, out let uri) || uri.IdnHost.Length == 0 {
                return false
            }
            try { host = Normalize(uri.IdnHost) }
            catch (ArgumentException) { return false }
            // A bare host is port-independent, including when its default URI port is 80.
            if text.EndsWith(']') == false && text.Contains(':') { port = uri.Port }
            return true
        }
    }
}
