package Galaxy.Runtime.Core

import Galaxy.Base.Configuration
import System
import System.Collections.Generic

internal sealed class FetchStartupEnvironment(environment EnvironmentSnapshot?, registry EnvironmentKnobRegistry) {
    internal let Warnings HashSet[string] = HashSet[string](StringComparer.Ordinal)

    internal func Read(key string) string? {
        if let snapshot = environment {
            return if snapshot.TryGet(key, out let value) { value } else { nil }
        }
        return ReadRegistered(registry, key)
    }

    internal func Warn(key string) { let _ = Warnings.Add(key) }

    shared {
        private let names []string = []string{"http_proxy", "HTTP_PROXY", "https_proxy", "HTTPS_PROXY", "no_proxy", "NO_PROXY",
            EnvironmentKnobRegistry.SystemProxyName,
            "SSL_CERT_DIR", "SSL_CERT_FILE", "NODE_EXTRA_CA_CERTS", "CURL_CA_BUNDLE",
            EnvironmentKnobRegistry.NativeHttpTimeoutName, EnvironmentKnobRegistry.LlmResponseMaxBytesName, "TERM_PROGRAM",
            EnvironmentKnobRegistry.ThinkingDisplayUpdatesName}

        internal func Capture(registry EnvironmentKnobRegistry, overrides IReadOnlyDictionary[string, string],
                              windows bool, startup IReadOnlyDictionary[string, string?]? = nil)
                             (EnvironmentSnapshot, FetchProxyEnvironment) {
            var proxyValues Dictionary[string, string?]?
            lock OperationalKnobEnvironment.ProxyConfigurationGate {
                proxyValues = FetchProxyEnvironment.CaptureConfirmed(
                    key -> ReadProxy(key, registry, overrides, windows, startup))
            }
            let snapshot = EnvironmentSnapshot.Capture(names, key ->
                if FetchProxyEnvironment.IsKey(key) { if proxyValues == nil { nil } else { proxyValues[key] } }
                else { ReadRegistered(registry, key) }, overrides, windows)
            return (snapshot, FetchProxyEnvironment.FromConfirmed(proxyValues))
        }

        internal func CaptureLiveProxy(registry EnvironmentKnobRegistry, windows bool,
                                       startup IReadOnlyDictionary[string, string?]? = nil) FetchProxyEnvironment {
            lock OperationalKnobEnvironment.ProxyConfigurationGate {
                return FetchProxyEnvironment.FromConfirmed(FetchProxyEnvironment.CaptureConfirmed(
                    key -> ReadProxy(key, registry, nil, windows, startup)))
            }
        }

        private func ReadProxy(key string, registry EnvironmentKnobRegistry, overrides IReadOnlyDictionary[string, string]?,
                               windows bool, startup IReadOnlyDictionary[string, string?]?) string? {
            if startup != nil && startup.TryGetValue(key, out let value) {
                return EnvironmentSnapshot.ReadInherited(key, _ -> value, windows)
            }
            return if overrides == nil { EnvironmentSnapshot.ReadInherited(key, registry.ReadFetchEnvironment, windows) }
                   else { EnvironmentSnapshot.ReadEffective(key, registry.ReadFetchEnvironment, overrides, windows) }
        }

        private func ReadRegistered(registry EnvironmentKnobRegistry, key string) string? {
            if key == EnvironmentKnobRegistry.NativeHttpTimeoutName { return registry.ReadNativeHttpTimeout() }
            if key == EnvironmentKnobRegistry.LlmResponseMaxBytesName { return registry.ReadLlmResponseMaxBytes() }
            if key == "TERM_PROGRAM" { return registry.ReadTermProgram() }
            if key == EnvironmentKnobRegistry.ThinkingDisplayUpdatesName { return registry.ReadThinkingDisplayUpdates() }
            return registry.ReadFetchEnvironment(key)
        }
    }
}
