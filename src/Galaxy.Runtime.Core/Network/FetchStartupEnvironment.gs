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
            "SSL_CERT_DIR", "SSL_CERT_FILE", "NODE_EXTRA_CA_CERTS", "CURL_CA_BUNDLE",
            EnvironmentKnobRegistry.NativeHttpTimeoutName, EnvironmentKnobRegistry.LlmResponseMaxBytesName, "TERM_PROGRAM"}

        internal func Capture(registry EnvironmentKnobRegistry, overrides IReadOnlyDictionary[string, string],
                              windows bool) EnvironmentSnapshot ->
            EnvironmentSnapshot.Capture(names, key -> ReadRegistered(registry, key), overrides, windows)

        internal func CaptureLiveProxy(registry EnvironmentKnobRegistry, windows bool) FetchProxyEnvironment {
            lock OperationalKnobEnvironment.ProxyConfigurationGate {
                return FetchProxyEnvironment.CaptureLive(
                    key -> EnvironmentSnapshot.ReadInherited(key, registry.ReadFetchEnvironment, windows))
            }
        }

        private func ReadRegistered(registry EnvironmentKnobRegistry, key string) string? {
            if key == EnvironmentKnobRegistry.NativeHttpTimeoutName { return registry.ReadNativeHttpTimeout() }
            if key == EnvironmentKnobRegistry.LlmResponseMaxBytesName { return registry.ReadLlmResponseMaxBytes() }
            if key == "TERM_PROGRAM" { return registry.ReadTermProgram() }
            return registry.ReadFetchEnvironment(key)
        }
    }
}
