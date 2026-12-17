package Galaxy.Base.Configuration

import System
import System.Collections.Generic
import System.Collections.Immutable

// Strongly-typed allowlist of runtime operational-knob environment variables (01 §11.1, 13 §3.13).
// Excludes all CLI/configuration variables (e.g. GALAXY_HOME, GALAXY_RUNTIME_PATH, feature flags, credentials).
public enum OperationalKnob {
    // 01 §11.1 core operational knobs
    ConnectionToken,
    RuntimeProcessFileLogging,
    AskpassEndpoint,
    McpBridgeEndpoint,
    ProcessLogFile,
    HttpProxy,
    HttpProxyLower,
    HttpsProxy,
    HttpsProxyLower,
    TmpDir,
    UseTgrepManaged,
    UseBuiltinRipgrep,
    RunProgramMaxSourceBytes,
    RunProgramMaxHeapBytes,
    RunProgramMaxExecutionSeconds,
    RunProgramMaxCalls,
    RunProgramMaxInFlight,
    BashPath,
    DisableLoginShellEnv,
    LoginShellEnvTimeoutMs,
    DetachedKeepOrphans,
    IndexHelperPath,

    // 13 §3.13 additional runtime operational knobs
    IdentityEndpoint,
    IdentityHeader,
    NoProxy,
    NoProxyLower,
    SystemProxy,
    ProxyKerberos,
    ProxyKerberosSpn,
    NodeExtraCaCerts,
    SslCertFile,
    CurlCaBundle,
    SslCertDir,
    NativeHttpTimeoutMs,
    LlmResponseMaxBytes,
    DisableWebSocketResponses,
    WebSocketMaxConnectionAgeSecs,
    DisableWebSocketHttpFallback,
    DisableResponsesReplaySanitation,
    AnthropicAdaptivePromptCacheTtl,
    LlamaCppServerPath,
    BackgroundCompactionThreshold,
    BufferExhaustionThreshold,
    Debug,
    AgentDebug,
    OtelEnabled,
    OtelExporterOtlpEndpoint,
    OtelExporterOtlpHeaders,
    OtelExporterOtlpTimeout,
    OtelExporterOtlpCertificate,
    OtelExporterOtlpClientCertificate,
    OtelExporterOtlpClientKey,
    OtelExporterOtlpProtocol,
    OtelExporterOtlpTracesEndpoint,
    OtelExporterOtlpTracesHeaders,
    OtelExporterOtlpTracesTimeout,
    OtelExporterOtlpTracesCertificate,
    OtelExporterOtlpTracesClientCertificate,
    OtelExporterOtlpTracesClientKey,
    OtelExporterOtlpTracesProtocol,
    OtelExporterOtlpMetricsEndpoint,
    OtelExporterOtlpMetricsHeaders,
    OtelExporterOtlpMetricsTimeout,
    OtelExporterOtlpMetricsCertificate,
    OtelExporterOtlpMetricsClientCertificate,
    OtelExporterOtlpMetricsClientKey,
    OtelExporterOtlpMetricsProtocol,
    OtelExporterOtlpLogsEndpoint,
    OtelExporterOtlpLogsHeaders,
    OtelExporterOtlpLogsTimeout,
    OtelExporterOtlpLogsCertificate,
    OtelExporterOtlpLogsClientCertificate,
    OtelExporterOtlpLogsClientKey,
    OtelExporterOtlpLogsProtocol,
    OtelLogsExporter,
    OtelLogLevel,
    OtelExporterType,
    OtelFileExporterPath,
    OtelSourceName,
    OtelServiceName,
    OtelResourceAttributes,
    OtelInstrumentationGenAiCaptureContent,
    OtelInstrumentationGenAiCaptureMessageContent,
    TraceParent,
    TraceState,
    HookAllowLocalhost,
    McpToolCache,
    OdrDebug,
    SandboxSupportOverride,
    ClaudeConfigDir,
    TaskWaitTimeoutSeconds,
    LargeOutputThresholdBytes,
    SkillCharBudget,
    EmbeddingOnlySkills,
    ForceEmbeddingRetrieval,
    ExecutionSubagentMaxTurns,
    SearchSubagentMaxToolCalls,
    WorkflowProgramMaxSourceBytes,
    WorkflowProgramMaxHeapBytes,
    WorkflowProgramMaxExecutionSeconds,
    DebugEnableSidekicks,
    KeepTempFiles,
    SessionFsFlushDebounceMs,
    SessionEventLogRotationBytes,
    StripReasoningOnResume,

    // Test-build-only deterministic clock hook (ADR-0002)
    TestClock
}

// Single runtime accessor permitted to call Environment.GetEnvironmentVariable (01 §1, §11.1, 09 §18.1).
// Enforced across all runtime assemblies by the compiled-IL explicit-configuration architecture guard.
public shared class OperationalKnobEnvironment {
    public let AllowedKnobNames ImmutableArray[string] = BuildAllowedKnobNames()

    // Known secret environment variables registered with the process-wide secret redaction filter (09 §18.1).
    // Intentionally NOT part of AllowedKnobNames so no runtime code can read them as configuration.
    public let RedactionSecretVariableNames ImmutableArray[string] = ImmutableArray.Create[string](
        "GALAXY_PROVIDER_API_KEY",
        "GALAXY_PROVIDER_API_KEY_COMMAND",
        "GALAXY_PROVIDER_BEARER_TOKEN",
        "GALAXY_PROVIDER_HEADERS",
        "ANTHROPIC_API_KEY",
        "OPENAI_API_KEY",
        "OPENAI_BASE_URL",
        "AZURE_OPENAI_API_KEY",
        "AZURE_OPENAI_API_ENDPOINT",
        "AZURE_OPENAI_KEY_VAULT_URI",
        "AZURE_OPENAI_KEY_VAULT_SECRET_NAME",
        "GITHUB_TOKEN",
        "GH_TOKEN",
        "GITHUB_PERSONAL_ACCESS_TOKEN",
        "GH_ENTERPRISE_TOKEN",
        "GITHUB_ENTERPRISE_TOKEN"
    )

    private let allowedSet HashSet[string] = BuildAllowedSet()

    public func GetVariableName(knob OperationalKnob) string {
        return switch knob {
            case OperationalKnob.ConnectionToken: "GALAXY_CONNECTION_TOKEN"
            case OperationalKnob.RuntimeProcessFileLogging: "GALAXY_RUNTIME_PROCESS_FILE_LOGGING"
            case OperationalKnob.AskpassEndpoint: "GALAXY_ASKPASS_ENDPOINT"
            case OperationalKnob.McpBridgeEndpoint: "GALAXY_MCP_BRIDGE_ENDPOINT"
            case OperationalKnob.ProcessLogFile: "GALAXY_PROCESS_LOG_FILE"
            case OperationalKnob.HttpProxy: "HTTP_PROXY"
            case OperationalKnob.HttpProxyLower: "http_proxy"
            case OperationalKnob.HttpsProxy: "HTTPS_PROXY"
            case OperationalKnob.HttpsProxyLower: "https_proxy"
            case OperationalKnob.TmpDir: "TMPDIR"
            case OperationalKnob.UseTgrepManaged: "USE_TGREP_MANAGED"
            case OperationalKnob.UseBuiltinRipgrep: "USE_BUILTIN_RIPGREP"
            case OperationalKnob.RunProgramMaxSourceBytes: "GALAXY_RUN_PROGRAM_MAX_SOURCE_BYTES"
            case OperationalKnob.RunProgramMaxHeapBytes: "GALAXY_RUN_PROGRAM_MAX_HEAP_BYTES"
            case OperationalKnob.RunProgramMaxExecutionSeconds: "GALAXY_RUN_PROGRAM_MAX_EXECUTION_SECONDS"
            case OperationalKnob.RunProgramMaxCalls: "GALAXY_RUN_PROGRAM_MAX_CALLS"
            case OperationalKnob.RunProgramMaxInFlight: "GALAXY_RUN_PROGRAM_MAX_IN_FLIGHT"
            case OperationalKnob.BashPath: "GALAXY_BASH_PATH"
            case OperationalKnob.DisableLoginShellEnv: "GALAXY_DISABLE_LOGIN_SHELL_ENV"
            case OperationalKnob.LoginShellEnvTimeoutMs: "GALAXY_LOGIN_SHELL_ENV_TIMEOUT_MS"
            case OperationalKnob.DetachedKeepOrphans: "GALAXY_DETACHED_KEEP_ORPHANS"
            case OperationalKnob.IndexHelperPath: "GALAXY_INDEX_HELPER_PATH"

            case OperationalKnob.IdentityEndpoint: "IDENTITY_ENDPOINT"
            case OperationalKnob.IdentityHeader: "IDENTITY_HEADER"
            case OperationalKnob.NoProxy: "NO_PROXY"
            case OperationalKnob.NoProxyLower: "no_proxy"
            case OperationalKnob.SystemProxy: "GALAXY_SYSTEM_PROXY"
            case OperationalKnob.ProxyKerberos: "GALAXY_PROXY_KERBEROS"
            case OperationalKnob.ProxyKerberosSpn: "GALAXY_PROXY_KERBEROS_SPN"
            case OperationalKnob.NodeExtraCaCerts: "NODE_EXTRA_CA_CERTS"
            case OperationalKnob.SslCertFile: "SSL_CERT_FILE"
            case OperationalKnob.CurlCaBundle: "CURL_CA_BUNDLE"
            case OperationalKnob.SslCertDir: "SSL_CERT_DIR"
            case OperationalKnob.NativeHttpTimeoutMs: "GALAXY_NATIVE_HTTP_TIMEOUT_MS"
            case OperationalKnob.LlmResponseMaxBytes: "GALAXY_LLM_RESPONSE_MAX_BYTES"
            case OperationalKnob.DisableWebSocketResponses: "GALAXY_DISABLE_WEBSOCKET_RESPONSES"
            case OperationalKnob.WebSocketMaxConnectionAgeSecs: "GALAXY_WEBSOCKET_MAX_CONNECTION_AGE_SECS"
            case OperationalKnob.DisableWebSocketHttpFallback: "GALAXY_DISABLE_WEBSOCKET_HTTP_FALLBACK"
            case OperationalKnob.DisableResponsesReplaySanitation: "GALAXY_DISABLE_RESPONSES_REPLAY_SANITATION"
            case OperationalKnob.AnthropicAdaptivePromptCacheTtl: "ANTHROPIC_ADAPTIVE_PROMPT_CACHE_TTL"
            case OperationalKnob.LlamaCppServerPath: "LLAMACPP_SERVER_PATH"
            case OperationalKnob.BackgroundCompactionThreshold: "GALAXY_BACKGROUND_COMPACTION_THRESHOLD"
            case OperationalKnob.BufferExhaustionThreshold: "GALAXY_BUFFER_EXHAUSTION_THRESHOLD"
            case OperationalKnob.Debug: "DEBUG"
            case OperationalKnob.AgentDebug: "GALAXY_AGENT_DEBUG"
            case OperationalKnob.OtelEnabled: "GALAXY_OTEL_ENABLED"
            case OperationalKnob.OtelExporterOtlpEndpoint: "OTEL_EXPORTER_OTLP_ENDPOINT"
            case OperationalKnob.OtelExporterOtlpHeaders: "OTEL_EXPORTER_OTLP_HEADERS"
            case OperationalKnob.OtelExporterOtlpTimeout: "OTEL_EXPORTER_OTLP_TIMEOUT"
            case OperationalKnob.OtelExporterOtlpCertificate: "OTEL_EXPORTER_OTLP_CERTIFICATE"
            case OperationalKnob.OtelExporterOtlpClientCertificate: "OTEL_EXPORTER_OTLP_CLIENT_CERTIFICATE"
            case OperationalKnob.OtelExporterOtlpClientKey: "OTEL_EXPORTER_OTLP_CLIENT_KEY"
            case OperationalKnob.OtelExporterOtlpProtocol: "OTEL_EXPORTER_OTLP_PROTOCOL"
            case OperationalKnob.OtelExporterOtlpTracesEndpoint: "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT"
            case OperationalKnob.OtelExporterOtlpTracesHeaders: "OTEL_EXPORTER_OTLP_TRACES_HEADERS"
            case OperationalKnob.OtelExporterOtlpTracesTimeout: "OTEL_EXPORTER_OTLP_TRACES_TIMEOUT"
            case OperationalKnob.OtelExporterOtlpTracesCertificate: "OTEL_EXPORTER_OTLP_TRACES_CERTIFICATE"
            case OperationalKnob.OtelExporterOtlpTracesClientCertificate: "OTEL_EXPORTER_OTLP_TRACES_CLIENT_CERTIFICATE"
            case OperationalKnob.OtelExporterOtlpTracesClientKey: "OTEL_EXPORTER_OTLP_TRACES_CLIENT_KEY"
            case OperationalKnob.OtelExporterOtlpTracesProtocol: "OTEL_EXPORTER_OTLP_TRACES_PROTOCOL"
            case OperationalKnob.OtelExporterOtlpMetricsEndpoint: "OTEL_EXPORTER_OTLP_METRICS_ENDPOINT"
            case OperationalKnob.OtelExporterOtlpMetricsHeaders: "OTEL_EXPORTER_OTLP_METRICS_HEADERS"
            case OperationalKnob.OtelExporterOtlpMetricsTimeout: "OTEL_EXPORTER_OTLP_METRICS_TIMEOUT"
            case OperationalKnob.OtelExporterOtlpMetricsCertificate: "OTEL_EXPORTER_OTLP_METRICS_CERTIFICATE"
            case OperationalKnob.OtelExporterOtlpMetricsClientCertificate: "OTEL_EXPORTER_OTLP_METRICS_CLIENT_CERTIFICATE"
            case OperationalKnob.OtelExporterOtlpMetricsClientKey: "OTEL_EXPORTER_OTLP_METRICS_CLIENT_KEY"
            case OperationalKnob.OtelExporterOtlpMetricsProtocol: "OTEL_EXPORTER_OTLP_METRICS_PROTOCOL"
            case OperationalKnob.OtelExporterOtlpLogsEndpoint: "OTEL_EXPORTER_OTLP_LOGS_ENDPOINT"
            case OperationalKnob.OtelExporterOtlpLogsHeaders: "OTEL_EXPORTER_OTLP_LOGS_HEADERS"
            case OperationalKnob.OtelExporterOtlpLogsTimeout: "OTEL_EXPORTER_OTLP_LOGS_TIMEOUT"
            case OperationalKnob.OtelExporterOtlpLogsCertificate: "OTEL_EXPORTER_OTLP_LOGS_CERTIFICATE"
            case OperationalKnob.OtelExporterOtlpLogsClientCertificate: "OTEL_EXPORTER_OTLP_LOGS_CLIENT_CERTIFICATE"
            case OperationalKnob.OtelExporterOtlpLogsClientKey: "OTEL_EXPORTER_OTLP_LOGS_CLIENT_KEY"
            case OperationalKnob.OtelExporterOtlpLogsProtocol: "OTEL_EXPORTER_OTLP_LOGS_PROTOCOL"
            case OperationalKnob.OtelLogsExporter: "OTEL_LOGS_EXPORTER"
            case OperationalKnob.OtelLogLevel: "GALAXY_OTEL_LOG_LEVEL"
            case OperationalKnob.OtelExporterType: "GALAXY_OTEL_EXPORTER_TYPE"
            case OperationalKnob.OtelFileExporterPath: "GALAXY_OTEL_FILE_EXPORTER_PATH"
            case OperationalKnob.OtelSourceName: "GALAXY_OTEL_SOURCE_NAME"
            case OperationalKnob.OtelServiceName: "OTEL_SERVICE_NAME"
            case OperationalKnob.OtelResourceAttributes: "OTEL_RESOURCE_ATTRIBUTES"
            case OperationalKnob.OtelInstrumentationGenAiCaptureContent: "OTEL_INSTRUMENTATION_GENAI_CAPTURE_CONTENT"
            case OperationalKnob.OtelInstrumentationGenAiCaptureMessageContent: "OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT"
            case OperationalKnob.TraceParent: "GALAXY_TRACEPARENT"
            case OperationalKnob.TraceState: "GALAXY_TRACESTATE"
            case OperationalKnob.HookAllowLocalhost: "GALAXY_HOOK_ALLOW_LOCALHOST"
            case OperationalKnob.McpToolCache: "GALAXY_MCP_TOOL_CACHE"
            case OperationalKnob.OdrDebug: "GALAXY_ODR_DEBUG"
            case OperationalKnob.SandboxSupportOverride: "GALAXY_SANDBOX_SUPPORT_OVERRIDE"
            case OperationalKnob.ClaudeConfigDir: "CLAUDE_CONFIG_DIR"
            case OperationalKnob.TaskWaitTimeoutSeconds: "GALAXY_TASK_WAIT_TIMEOUT_SECONDS"
            case OperationalKnob.LargeOutputThresholdBytes: "GALAXY_LARGE_OUTPUT_THRESHOLD_BYTES"
            case OperationalKnob.SkillCharBudget: "GALAXY_SKILL_CHAR_BUDGET"
            case OperationalKnob.EmbeddingOnlySkills: "GALAXY_EMBEDDING_ONLY_SKILLS"
            case OperationalKnob.ForceEmbeddingRetrieval: "GALAXY_FORCE_EMBEDDING_RETRIEVAL"
            case OperationalKnob.ExecutionSubagentMaxTurns: "GALAXY_EXECUTION_SUBAGENT_MAX_TURNS"
            case OperationalKnob.SearchSubagentMaxToolCalls: "GALAXY_SEARCH_SUBAGENT_MAX_TOOL_CALLS"
            case OperationalKnob.WorkflowProgramMaxSourceBytes: "GALAXY_WORKFLOW_PROGRAM_MAX_SOURCE_BYTES"
            case OperationalKnob.WorkflowProgramMaxHeapBytes: "GALAXY_WORKFLOW_PROGRAM_MAX_HEAP_BYTES"
            case OperationalKnob.WorkflowProgramMaxExecutionSeconds: "GALAXY_WORKFLOW_PROGRAM_MAX_EXECUTION_SECONDS"
            case OperationalKnob.DebugEnableSidekicks: "GALAXY_DEBUG_ENABLE_SIDEKICKS"
            case OperationalKnob.KeepTempFiles: "GALAXY_KEEP_TEMP_FILES"
            case OperationalKnob.SessionFsFlushDebounceMs: "GALAXY_SESSIONFS_FLUSH_DEBOUNCE_MS"
            case OperationalKnob.SessionEventLogRotationBytes: "GALAXY_SESSION_EVENT_LOG_ROTATION_BYTES"
            case OperationalKnob.StripReasoningOnResume: "GALAXY_STRIP_REASONING_ON_RESUME"
            case OperationalKnob.TestClock: "GALAXY_TEST_CLOCK"
            default: throw ArgumentOutOfRangeException("knob", "Unknown operational knob.")
        }
    }

    public func IsAllowedKnob(name string?) bool {
        if name == nil || name.Length == 0 {
            return false
        }
        return allowedSet.Contains(name)
    }

    public func Get(knob OperationalKnob) string? {
        return Environment.GetEnvironmentVariable(GetVariableName(knob))
    }

    public func Get(name string) string? {
        ArgumentException.ThrowIfNullOrWhiteSpace(name, "name")
        if !allowedSet.Contains(name) {
            throw ArgumentException("Environment variable '$name' is not an allowed runtime operational knob.", "name")
        }
        return Environment.GetEnvironmentVariable(name)
    }

    public func TryGet(knob OperationalKnob, out value string?) bool {
        let resolved = Get(knob)
        value = resolved
        return resolved != nil
    }

    // One-way redaction refresh (09 §18.1): feeds non-empty live values of known secret environment
    // variables and optional host-declared sensitive variable names directly into the redaction filter.
    public func RefreshRedactionValues(register Action[string], hostDeclaredSecretNames IReadOnlyList[string]? = nil) {
        ArgumentNullException.ThrowIfNull(register, "register")
        let comparer = if OperatingSystem.IsWindows() { StringComparer.OrdinalIgnoreCase } else { StringComparer.Ordinal }
        let seen = HashSet[string](comparer)
        for name in RedactionSecretVariableNames {
            if seen.Add(name) {
                let value = Environment.GetEnvironmentVariable(name)
                if value != nil && value.Length > 0 {
                    register(value)
                }
            }
        }
        if let extra = hostDeclaredSecretNames {
            for name in extra {
                if name == nil || string.IsNullOrWhiteSpace(name) {
                    continue
                }
                let trimmed = name.Trim()
                if seen.Add(trimmed) {
                    let value = Environment.GetEnvironmentVariable(trimmed)
                    if value != nil && value.Length > 0 {
                        register(value)
                    }
                }
            }
        }
    }

    private func BuildAllowedKnobNames() ImmutableArray[string] {
        return ImmutableArray.CreateRange([]string{
            // 01 §11.1 core operational knobs
            "GALAXY_CONNECTION_TOKEN",
            "GALAXY_RUNTIME_PROCESS_FILE_LOGGING",
            "GALAXY_ASKPASS_ENDPOINT",
            "GALAXY_MCP_BRIDGE_ENDPOINT",
            "GALAXY_PROCESS_LOG_FILE",
            "HTTP_PROXY",
            "http_proxy",
            "HTTPS_PROXY",
            "https_proxy",
            "TMPDIR",
            "USE_TGREP_MANAGED",
            "USE_BUILTIN_RIPGREP",
            "GALAXY_RUN_PROGRAM_MAX_SOURCE_BYTES",
            "GALAXY_RUN_PROGRAM_MAX_HEAP_BYTES",
            "GALAXY_RUN_PROGRAM_MAX_EXECUTION_SECONDS",
            "GALAXY_RUN_PROGRAM_MAX_CALLS",
            "GALAXY_RUN_PROGRAM_MAX_IN_FLIGHT",
            "GALAXY_BASH_PATH",
            "GALAXY_DISABLE_LOGIN_SHELL_ENV",
            "GALAXY_LOGIN_SHELL_ENV_TIMEOUT_MS",
            "GALAXY_DETACHED_KEEP_ORPHANS",
            "GALAXY_INDEX_HELPER_PATH",

            // 13 §3.13 additional runtime operational knobs
            "IDENTITY_ENDPOINT",
            "IDENTITY_HEADER",
            "NO_PROXY",
            "no_proxy",
            "GALAXY_SYSTEM_PROXY",
            "GALAXY_PROXY_KERBEROS",
            "GALAXY_PROXY_KERBEROS_SPN",
            "NODE_EXTRA_CA_CERTS",
            "SSL_CERT_FILE",
            "CURL_CA_BUNDLE",
            "SSL_CERT_DIR",
            "GALAXY_NATIVE_HTTP_TIMEOUT_MS",
            "GALAXY_LLM_RESPONSE_MAX_BYTES",
            "GALAXY_DISABLE_WEBSOCKET_RESPONSES",
            "GALAXY_WEBSOCKET_MAX_CONNECTION_AGE_SECS",
            "GALAXY_DISABLE_WEBSOCKET_HTTP_FALLBACK",
            "GALAXY_DISABLE_RESPONSES_REPLAY_SANITATION",
            "ANTHROPIC_ADAPTIVE_PROMPT_CACHE_TTL",
            "LLAMACPP_SERVER_PATH",
            "GALAXY_BACKGROUND_COMPACTION_THRESHOLD",
            "GALAXY_BUFFER_EXHAUSTION_THRESHOLD",
            "DEBUG",
            "GALAXY_AGENT_DEBUG",
            "GALAXY_OTEL_ENABLED",
            "OTEL_EXPORTER_OTLP_ENDPOINT",
            "OTEL_EXPORTER_OTLP_HEADERS",
            "OTEL_EXPORTER_OTLP_TIMEOUT",
            "OTEL_EXPORTER_OTLP_CERTIFICATE",
            "OTEL_EXPORTER_OTLP_CLIENT_CERTIFICATE",
            "OTEL_EXPORTER_OTLP_CLIENT_KEY",
            "OTEL_EXPORTER_OTLP_PROTOCOL",
            "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT",
            "OTEL_EXPORTER_OTLP_TRACES_HEADERS",
            "OTEL_EXPORTER_OTLP_TRACES_TIMEOUT",
            "OTEL_EXPORTER_OTLP_TRACES_CERTIFICATE",
            "OTEL_EXPORTER_OTLP_TRACES_CLIENT_CERTIFICATE",
            "OTEL_EXPORTER_OTLP_TRACES_CLIENT_KEY",
            "OTEL_EXPORTER_OTLP_TRACES_PROTOCOL",
            "OTEL_EXPORTER_OTLP_METRICS_ENDPOINT",
            "OTEL_EXPORTER_OTLP_METRICS_HEADERS",
            "OTEL_EXPORTER_OTLP_METRICS_TIMEOUT",
            "OTEL_EXPORTER_OTLP_METRICS_CERTIFICATE",
            "OTEL_EXPORTER_OTLP_METRICS_CLIENT_CERTIFICATE",
            "OTEL_EXPORTER_OTLP_METRICS_CLIENT_KEY",
            "OTEL_EXPORTER_OTLP_METRICS_PROTOCOL",
            "OTEL_EXPORTER_OTLP_LOGS_ENDPOINT",
            "OTEL_EXPORTER_OTLP_LOGS_HEADERS",
            "OTEL_EXPORTER_OTLP_LOGS_TIMEOUT",
            "OTEL_EXPORTER_OTLP_LOGS_CERTIFICATE",
            "OTEL_EXPORTER_OTLP_LOGS_CLIENT_CERTIFICATE",
            "OTEL_EXPORTER_OTLP_LOGS_CLIENT_KEY",
            "OTEL_EXPORTER_OTLP_LOGS_PROTOCOL",
            "OTEL_LOGS_EXPORTER",
            "GALAXY_OTEL_LOG_LEVEL",
            "GALAXY_OTEL_EXPORTER_TYPE",
            "GALAXY_OTEL_FILE_EXPORTER_PATH",
            "GALAXY_OTEL_SOURCE_NAME",
            "OTEL_SERVICE_NAME",
            "OTEL_RESOURCE_ATTRIBUTES",
            "OTEL_INSTRUMENTATION_GENAI_CAPTURE_CONTENT",
            "OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT",
            "GALAXY_TRACEPARENT",
            "GALAXY_TRACESTATE",
            "GALAXY_HOOK_ALLOW_LOCALHOST",
            "GALAXY_MCP_TOOL_CACHE",
            "GALAXY_ODR_DEBUG",
            "GALAXY_SANDBOX_SUPPORT_OVERRIDE",
            "CLAUDE_CONFIG_DIR",
            "GALAXY_TASK_WAIT_TIMEOUT_SECONDS",
            "GALAXY_LARGE_OUTPUT_THRESHOLD_BYTES",
            "GALAXY_SKILL_CHAR_BUDGET",
            "GALAXY_EMBEDDING_ONLY_SKILLS",
            "GALAXY_FORCE_EMBEDDING_RETRIEVAL",
            "GALAXY_EXECUTION_SUBAGENT_MAX_TURNS",
            "GALAXY_SEARCH_SUBAGENT_MAX_TOOL_CALLS",
            "GALAXY_WORKFLOW_PROGRAM_MAX_SOURCE_BYTES",
            "GALAXY_WORKFLOW_PROGRAM_MAX_HEAP_BYTES",
            "GALAXY_WORKFLOW_PROGRAM_MAX_EXECUTION_SECONDS",
            "GALAXY_DEBUG_ENABLE_SIDEKICKS",
            "GALAXY_KEEP_TEMP_FILES",
            "GALAXY_SESSIONFS_FLUSH_DEBOUNCE_MS",
            "GALAXY_SESSION_EVENT_LOG_ROTATION_BYTES",
            "GALAXY_STRIP_REASONING_ON_RESUME",

            // Test-build-only deterministic clock hook (ADR-0002)
            "GALAXY_TEST_CLOCK"
        })
    }

    private func BuildAllowedSet() HashSet[string] {
        let set = HashSet[string](StringComparer.Ordinal)
        for name in AllowedKnobNames {
            let _ = set.Add(name)
        }
        return set
    }
}
