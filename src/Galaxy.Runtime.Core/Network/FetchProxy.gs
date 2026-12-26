package Galaxy.Runtime.Core

import Galaxy.Base.Configuration
import System
import System.Collections.Generic
import System.Net
import System.Net.Sockets
import System.Threading
import System.Threading.Tasks

// No result defers to the environment; a result with no proxy is an explicit DIRECT route.
internal data class FetchProxyRoute(Proxy Uri?)
internal data class FetchProxyContext(Target Uri, Environment FetchProxyEnvironment, Policy ProxyMode, Owner FetchOwner)

internal sealed class FetchProxyConfigurationException(message string) : InvalidOperationException(message)

internal data class FetchProxyEnvironment(HttpProxy string?, HttpsProxy string?, NoProxy string?, Unstable bool = false,
                                          SystemProxy string? = nil) {
    internal prop RejectReplacementCharacter bool { get; init; }

    shared {
        private let names []string = []string{"http_proxy", "HTTP_PROXY", "https_proxy", "HTTPS_PROXY", "no_proxy", "NO_PROXY",
            EnvironmentKnobRegistry.SystemProxyName}

        internal func Capture(read Func[string, string?]) FetchProxyEnvironment ->
            FetchProxyEnvironment(Pick(read, "http_proxy", "HTTP_PROXY"),
                Pick(read, "https_proxy", "HTTPS_PROXY"), Pick(read, "no_proxy", "NO_PROXY"),
                SystemProxy: NonBlank(read(EnvironmentKnobRegistry.SystemProxyName)))

        internal func IsKey(name string) bool -> Array.IndexOf(names, name) >= 0

        internal func CaptureConfirmed(read Func[string, string?]) Dictionary[string, string?]? {
            let values = Dictionary[string, string?](StringComparer.Ordinal)
            for attempt in 0 ... 3 {
                for name in names { values[name] = read(name) }
                // Confirm in reverse order so a change of spelling cannot look like removal.
                var stable = true
                for var i = names.Length - 1; i >= 0; i-- {
                    let name = names[i]
                    if !string.Equals(values[name], read(name), StringComparison.Ordinal) { stable = false }
                }
                if stable { return values }
            }
            return nil
        }

        internal func FromConfirmed(values IReadOnlyDictionary[string, string?]?) FetchProxyEnvironment ->
            if values == nil { FetchProxyEnvironment(nil, nil, nil, Unstable: true) }
            else { Capture(key -> values[key]) }

        private func Pick(read Func[string, string?], lower string, upper string) string? ->
            NonBlank(read(lower)) ?? NonBlank(read(upper))

        private func NonBlank(value string?) string? -> if string.IsNullOrWhiteSpace(value) { nil } else { value }
    }
}

internal shared class FetchProxy {
    internal async func SelectAsync(context FetchProxyContext,
                         resolve Func[FetchProxyContext, CancellationToken, ValueTask[FetchProxyRoute?]]?,
                         cancellation CancellationToken) ValueTask[Uri?] {
        if NetworkAdmission.IsLoopback(NetworkAdmission.Normalize(context.Target.IdnHost)) { return nil }
        if context.Environment.Unstable {
            throw FetchProxyConfigurationException("Proxy environment changed during capture.")
        }
        if context.Policy == ProxyMode.Ambient && resolve != nil {
            if let route = await resolve(context, cancellation).ConfigureAwait(false) { return route.Proxy }
        }
        let env = context.Environment
        if MatchesNoProxy(context.Target, env.NoProxy) { return nil }
        let value = if context.Target.Scheme is "https" or "wss" { env.HttpsProxy ?? env.HttpProxy }
            else { env.HttpProxy ?? env.HttpsProxy }
        if value != nil {
            if !env.RejectReplacementCharacter || !value.Contains('\uFFFD') {
                if let proxy = Parse(value) { return proxy }
            }
            throw FetchProxyConfigurationException("Invalid environment proxy URL.")
        }
        if context.Policy == ProxyMode.Environment || env.SystemProxy?.Trim() == "0" ||
            string.Equals(env.SystemProxy?.Trim(), "false", StringComparison.OrdinalIgnoreCase) { return nil }
        throw FetchProxyConfigurationException("Ambient proxy routing is not available.")
    }

    private func Parse(value string) Uri? {
        let normalized = EnvironmentKnobRegistry.NormalizeProxyUrl(value)
        if Uri.TryCreate(normalized, UriKind.Absolute, out let proxy) && (proxy.Scheme is "http" or "https") &&
            proxy.Host.Length != 0 && proxy.AbsolutePath == "/" && proxy.Query.Length == 0 && proxy.Fragment.Length == 0 {
            return proxy
        }
        return nil
    }

    private func MatchesNoProxy(target Uri, rules string?) bool {
        if rules == nil { return false }
        let literal = target.IdnHost
        let host = NetworkAdmission.Normalize(literal)
        let address = if IPAddress.TryParse(literal.Trim('[', ']').TrimEnd('.'), out let parsed) { parsed } else { nil }
        for raw in rules.Split(',') {
            var rule = raw.Trim()
            if rule == "*" { return true }
            if rule.Length == 0 { continue }
            let slash = rule.IndexOf('/')
            if slash >= 0 {
                if address != nil {
                    let prefix = rule.Substring(0, slash)
                    let network = prefix.Trim('[', ']') + rule.Substring(slash)
                    if IPNetwork.TryParse(network, out let cidr) && ContainsAddress(cidr, address) { return true }
                }
                continue
            }
            if rule.StartsWith("*.", StringComparison.Ordinal) { rule = rule.Substring(2) }
            if rule.StartsWith('.') { rule = rule.Substring(1) }
            if !NetworkAdmission.TryParseRule(rule, out let candidate, out let port) ||
                (port != -1 && port != target.Port) { continue }
            if host == candidate || (address == nil && !IPAddress.TryParse(candidate, out _) &&
                host.EndsWith("." + candidate, StringComparison.Ordinal)) { return true }
        }
        return false
    }

    private func ContainsAddress(cidr IPNetwork, address IPAddress) bool ->
        cidr.Contains(address) ||
        (address.IsIPv4MappedToIPv6 && cidr.Contains(address.MapToIPv4())) ||
        (address.AddressFamily == AddressFamily.InterNetwork && cidr.BaseAddress.IsIPv4MappedToIPv6 &&
            cidr.Contains(address.MapToIPv6()))
}
