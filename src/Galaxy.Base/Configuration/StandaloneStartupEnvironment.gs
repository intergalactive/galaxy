package Galaxy.Base.Configuration

import Galaxy.Base.Redaction
import System
import System.Collections.Generic
import System.Text.Json

internal data class StartupEnvironmentChanges(Values IReadOnlyDictionary[string, string]?,
                                             Remove IReadOnlyList[string]?, AppliedProxyForLog string? = nil) {
    internal func CreateOverlay(windows bool) IReadOnlyDictionary[string, string?] {
        let overlay = Dictionary[string, string?](if windows { StringComparer.OrdinalIgnoreCase } else { StringComparer.Ordinal })
        for name in Remove!! { overlay[name] = nil }
        for entry in Values!! {
            // Replace the spelling too when a Windows removal and assignment name the same variable.
            let _ = overlay.Remove(entry.Key)
            overlay[entry.Key] = entry.Value
        }
        return overlay
    }
}

internal shared class StandaloneStartupEnvironment {
    private const Spn string = "GALAXY_PROXY_KERBEROS_SPN"
    private let proxies []string = []string{"https_proxy", "HTTPS_PROXY", "http_proxy", "HTTP_PROXY"}

    internal func Resolve(sources IReadOnlyList[string], tempDirectory string,
                          registry EnvironmentKnobRegistry? = nil) StartupEnvironmentChanges {
        let user = SettingsResolution.ReadUsers(sources, value -> value)
        let values = Dictionary[string, string](StringComparer.Ordinal)
        let remove = List[string]()
        var explicitProxy = false
        for name in proxies {
            if let value = ReadKnob(name, registry) {
                if string.IsNullOrWhiteSpace(value) { remove.Add(name) }
                else { explicitProxy = true }
            }
        }

        var appliedProxy string? = nil
        if !explicitProxy {
            if let proxy = NonBlankSetting(user, "proxyUrl") {
                values.Add("HTTP_PROXY", proxy)
                values.Add("HTTPS_PROXY", proxy)
                appliedProxy = ProxyForLog(proxy)
            }
        }
        if ReadKnob(Spn, registry) == nil {
            if let principal = NonBlankSetting(user, "proxyKerberosServicePrincipal") {
                values.Add(Spn, principal)
            }
        }
        values.Add("TMPDIR", tempDirectory)
        return StartupEnvironmentChanges(values, remove, appliedProxy)
    }

    internal func ReadKnob(name string, registry EnvironmentKnobRegistry? = nil) string? ->
        (registry ?? EnvironmentKnobRegistry.Process).ReadExact(name)

    private func NonBlankSetting(user SettingsSnapshot, key string) string? {
        if !user.Values.TryGetValue(key, out let value) || value.ValueKind != JsonValueKind.String { return nil }
        let text = value.GetString()
        return if string.IsNullOrWhiteSpace(text) { nil } else { text }
    }

    internal func ProxyForLog(proxy string) string {
        for ch in proxy {
            if char.IsWhiteSpace(ch) || char.IsControl(ch) || ch == '\\' { return RedactionFilter.Marker }
        }
        let normalized = EnvironmentKnobRegistry.NormalizeProxyUrl(proxy)
        if !Uri.TryCreate(normalized, UriKind.Absolute, out let uri) || uri.Host.Length == 0 {
            return RedactionFilter.Marker
        }
        let userInfo = if uri.UserInfo.Length == 0 { "" } else { RedactionFilter.Marker + "@" }
        return uri.Scheme + "://" + userInfo + uri.Authority
    }
}
