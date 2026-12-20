package Galaxy.Sdk

import System
import System.Globalization
import System.Net
import System.Net.Sockets

internal class RuntimeAddress {
    internal prop Host string { get; }
    internal prop Port int32 { get; }

    private init(host string, port int32) {
        Host = host
        Port = port
    }

    shared {
        internal func OwnedTcp(port int32, bindHost string?) RuntimeAddress {
            let host = bindHost ?? "127.0.0.1"
            if !IPAddress.TryParse(host, out let parsed) { return RuntimeAddress(host, port) }
            let address = parsed.IsIPv4MappedToIPv6 ? parsed.MapToIPv4() : parsed
            if address.Equals(IPAddress.Any) { return RuntimeAddress("127.0.0.1", port) }
            if address.Equals(IPAddress.IPv6Any) { return RuntimeAddress("::1", port) }
            return RuntimeAddress(address.ToString(), port)
        }

        internal func Parse(url string?) RuntimeAddress? {
            guard let input = url else { return nil }
            if input.IndexOf('\0') >= 0 {
                return nil
            }
            let hasAlias = input.StartsWith("http://", StringComparison.OrdinalIgnoreCase)
            let address = hasAlias ? input.Substring(7) : input
            var host = "localhost"
            var portText = address

            if address.StartsWith("[", StringComparison.Ordinal) {
                let end = address.IndexOf(']')
                if end < 0 || end + 1 >= address.Length || address[end + 1] != ':' {
                    return nil
                }
                host = address.Substring(1, end - 1)
                let zone = host.IndexOf('%')
                let literal = zone < 0 ? host : host.Substring(0, zone)
                // Resolving a named IPv6 zone can query network interfaces. Defer that to connect.
                if zone >= 0 && !IsZoneId(host.Substring(zone + 1)) {
                    return nil
                }
                if !IPAddress.TryParse(literal, out let ip) || ip.AddressFamily != AddressFamily.InterNetworkV6 {
                    return nil
                }
                portText = address.Substring(end + 2)
            } else if address.IndexOf(':') >= 0 {
                let colon = address.IndexOf(':')
                host = address.Substring(0, colon)
                portText = address.Substring(colon + 1)
                let hostKind = Uri.CheckHostName(host)
                if hostKind != UriHostNameType.Dns && hostKind != UriHostNameType.IPv4 {
                    return nil
                }
            } else if hasAlias {
                return nil
            }

            if !int32.TryParse(portText, NumberStyles.None, CultureInfo.InvariantCulture, out let port) ||
                port < 1 || port > 65535 {
                return nil
            }
            return RuntimeAddress(host, port)
        }

        private func IsZoneId(value string) bool {
            if value.Length == 0 {
                return false
            }
            for ch in value {
                if !((ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') ||
                    (ch >= '0' && ch <= '9') || ch == '_' || ch == '-' || ch == '.' || ch == '~') {
                    return false
                }
            }
            return true
        }
    }
}
