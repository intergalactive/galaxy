package Galaxy.Sdk

import System.Collections.Generic
import System.Text.Json.Serialization

public class RuntimeConfiguration {
    public prop DataDirectory string
    public prop ConfigSources List[string]?
    public prop SecretStore string?
    public prop ProxyMode string?
    public prop Logging RuntimeLoggingConfiguration?
    public prop ManagedPolicySources List[RuntimePolicySource]?
    public prop RuntimeVersion string?
    public prop Framing string?
    public prop Offline RuntimeOfflineConfiguration?
    public prop OwnerlessSessionSeconds int64
    public prop Automations bool
    public prop Daemon RuntimeDaemonConfiguration?
    public init() { DataDirectory = "" }
}

public class RuntimeLoggingConfiguration {
    public prop Level string?
    public prop Directory string?
    public prop FileLogging bool
}

public class RuntimePolicySource {
    public prop Kind string?
    public prop Location string?
}

public class RuntimeOfflineConfiguration {
    public prop Enabled bool
    public prop AllowedHosts List[string]?
}

public class RuntimeDaemonConfiguration {
    public prop Endpoint string?
    public prop StartedAt string?
    public prop IdleExitSeconds int64
    public prop Retired bool
}

public class PingResult {
    public prop Message string
    public prop Timestamp string
    public prop ProtocolVersion int64
    public init() {
        Message = ""
        Timestamp = ""
    }
}

@JsonSourceGenerationOptions(PropertyNamingPolicy: JsonKnownNamingPolicy.CamelCase, GenerationMode: JsonSourceGenerationMode.Metadata)
@JsonSerializable(typeof(RuntimeConfiguration))
@JsonSerializable(typeof(PingResult))
internal partial class SdkHandshakeJsonContext : JsonSerializerContext {}
