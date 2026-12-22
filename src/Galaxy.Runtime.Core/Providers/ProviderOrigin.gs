package Galaxy.Runtime.Core.Providers

import System
import System.Net

internal enum ProviderOriginClass { Local, Remote }

internal data class ProviderOrigin(Class ProviderOriginClass, Value string) {
    internal prop ClassName string -> if Class == ProviderOriginClass.Local { "local" } else { "remote" }

    shared {
        internal func Classify(kind ProviderKind, baseUrl Uri?, serverKind string? = nil) ProviderOrigin {
            if kind == ProviderKind.LocalModel { return ProviderOrigin(ProviderOriginClass.Local, "local_managed") }
            if kind == ProviderKind.OpenAi && (serverKind != nil || IsLoopback(baseUrl)) {
                return ProviderOrigin(ProviderOriginClass.Local, "local_user")
            }
            return ProviderOrigin(ProviderOriginClass.Remote, "remote_user")
        }

        private func IsLoopback(url Uri?) bool {
            if url == nil { return false }
            let host = url.DnsSafeHost.TrimEnd('.')
            if string.Equals(host, "localhost", StringComparison.OrdinalIgnoreCase) { return true }
            if !IPAddress.TryParse(host, out let address) { return false }
            return IPAddress.IsLoopback(if address.IsIPv4MappedToIPv6 { address.MapToIPv4() } else { address })
        }
    }
}
