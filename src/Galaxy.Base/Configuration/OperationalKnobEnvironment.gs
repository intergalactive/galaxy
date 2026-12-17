package Galaxy.Base.Configuration

import Galaxy.Base.Concurrency
import System
import System.Collections.Generic
import System.Collections.Immutable

@assembly: System.Runtime.CompilerServices.InternalsVisibleTo("Galaxy.Base.Tests")

// Strongly-typed allowlist of the 22 runtime operational-knob environment variables (01 §11.1).
// Excludes CLI/configuration variables (e.g. GALAXY_HOME, GALAXY_RUNTIME_PATH, feature flags,
// credentials), DOTNET_GCHeapHardLimit (consumed by the CLR), and test hooks isolated elsewhere.
public enum OperationalKnob {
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
    IndexHelperPath
}

// Narrow internal one-way sink implemented by the process-wide secret redaction filter (09 §18.1).
internal interface IRedactionEnvironmentSink {
    func RegisterSecretValue(value string);
}

// Dedicated runtime accessor permitted to read 01 §11.1 operational knobs and perform
// one-way 09 §18.1 redaction refreshes. Enforced across all runtime assemblies by the
// compiled-IL explicit-configuration architecture guard.
public shared class OperationalKnobEnvironment {
    public let AllowedKnobNames ImmutableArray[string] = ImmutableArray.CreateRange([]string{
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
        "GALAXY_INDEX_HELPER_PATH"
    })

    // Fixed 09 §18.1 secret environment variable list registered with the process-wide redaction filter.
    // Intentionally excluded from AllowedKnobNames so no runtime code can read them as configuration.
    public let RedactionSecretVariableNames ImmutableArray[string] = ImmutableArray.CreateRange([]string{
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
    })

    private let allowedSet HashSet[string] = BuildAllowedSet()
    private let processRedactionSink SetOnce[IRedactionEnvironmentSink] = SetOnce[IRedactionEnvironmentSink]()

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

    // Registers the single process-wide one-way redaction sink (first writer wins).
    internal func TryRegisterProcessRedactionSink(sink IRedactionEnvironmentSink) bool {
        ArgumentNullException.ThrowIfNull(sink, "sink")
        return processRedactionSink.TrySet(sink)
    }

    // Triggers a one-way refresh of the fixed 09 §18.1 secret variables into the registered
    // process-wide redaction sink without returning or exposing any values to the caller.
    public func TriggerRedactionRefresh() bool {
        if processRedactionSink.TryGet(out let sink) {
            RefreshRedactionValues(sink)
            return true
        }
        return false
    }

    // Internal one-way refresh strictly over the fixed 09 §18.1 secret environment variable list.
    internal func RefreshRedactionValues(sink IRedactionEnvironmentSink) {
        ArgumentNullException.ThrowIfNull(sink, "sink")
        for name in RedactionSecretVariableNames {
            let value = Environment.GetEnvironmentVariable(name)
            if value != nil && value.Length > 0 {
                sink.RegisterSecretValue(value)
            }
        }
    }

    private func BuildAllowedSet() HashSet[string] {
        let set = HashSet[string](StringComparer.Ordinal)
        for name in AllowedKnobNames {
            let _ = set.Add(name)
        }
        return set
    }
}
