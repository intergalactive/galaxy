package Galaxy.Base.Strings

public shared class SettingsStrings {
    public func SchemaInputComment() string ->
        "Validate parsed settings after resolving duplicate names (last value wins) in objects checked by the schema. For repository settings, first remove exact __proto__, constructor, and prototype property names recursively."

    public func Description(path string) string -> switch path {
        case "$$schema": "Editor schema reference; Galaxy does not fetch it."
        case "proxyMode": "Proxy selection for command-line launches."
        case "proxyUrl": "Explicit proxy URL for HTTP and HTTPS requests."
        case "proxyKerberosServicePrincipal": "Service principal override for Negotiate proxy authentication."
        case "logLevel": "Logging verbosity."
        case "service.agent.modelFamily": "Fallback model-policy slot key, used after the behavior model ID."
        case "memory": "Agentic memory settings. A boolean sets memory.enabled."
        case "telemetry": "Telemetry settings."
        case "tools": "Tool settings."
        case "tools.largeOutput": "Settings for spilling large tool output to a file."
        case "tools.largeOutput.enabled": "Allow large tool output to spill to a file."
        case "tools.largeOutput.maxSizeBytes": "Tool output threshold in bytes."
        case "tools.largeOutput.outputDir": "Directory for spilled tool output."
        case "telemetry.capture": "Opt-ins for recording content in telemetry."
        case "telemetry.capture.identity": "Capture identity information."
        case "telemetry.capture.prompts": "Capture prompts."
        case "telemetry.capture.responses": "Capture responses."
        case "telemetry.capture.toolArguments": "Capture tool arguments."
        case "telemetry.capture.toolOutput": "Capture tool output."
        case "telemetry.capture.policyDetail": "Capture policy details."
        case "telemetry.headersProvider": "Command that refreshes telemetry exporter headers without invoking a shell."
        case "telemetry.headersProvider.path": "Absolute path to the headers provider executable."
        case "telemetry.headersProvider.args": "Arguments passed to the headers provider."
        case "telemetry.headersProvider.refreshIntervalMs": "Headers refresh interval in milliseconds."
        case "enabledFeatureFlags": "Boolean overrides keyed by feature flag name."
        case "service": "Runtime service configuration."
        case "service.agent": "Agent service configuration."
        case "service.agent.retryPolicy": "Agent retry configuration."
        case "service.agent.retryPolicy.errorCodesToRetry": "Extra retryable HTTP statuses or inclusive status ranges. Omit a range end to include all higher HTTP statuses."
        default: throw System.ArgumentOutOfRangeException(nameof(path))
    }
}
