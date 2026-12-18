package Galaxy.Base.Configuration

import Galaxy.Base.Time
import System
import System.Collections.Generic
import System.Diagnostics

internal shared class OperationalKnobEnvironment {
    internal func Read(name string) string? {
        return switch name {
            case "GALAXY_CONNECTION_TOKEN", "GALAXY_RUNTIME_PROCESS_FILE_LOGGING",
                 "DOTNET_GCHeapHardLimit", "GALAXY_ASKPASS_ENDPOINT", "GALAXY_MCP_BRIDGE_ENDPOINT",
                 "GALAXY_PROCESS_LOG_FILE", "HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy",
                 "TMPDIR", "USE_TGREP_MANAGED", "USE_BUILTIN_RIPGREP",
                 "GALAXY_RUN_PROGRAM_MAX_SOURCE_BYTES", "GALAXY_RUN_PROGRAM_MAX_HEAP_BYTES",
                 "GALAXY_RUN_PROGRAM_MAX_EXECUTION_SECONDS", "GALAXY_RUN_PROGRAM_MAX_CALLS",
                 "GALAXY_RUN_PROGRAM_MAX_IN_FLIGHT", "GALAXY_BASH_PATH",
                 "GALAXY_DISABLE_LOGIN_SHELL_ENV", "GALAXY_LOGIN_SHELL_ENV_TIMEOUT_MS",
                 "GALAXY_DETACHED_KEEP_ORPHANS", "GALAXY_INDEX_HELPER_PATH":
                Environment.GetEnvironmentVariable(name)
            default: throw ArgumentException("Not a runtime operational knob.", nameof(name))
        }
    }

    // Test harness only; Release still rejects a hook request without running it.
    internal func ReadTestClockHook() string? -> Environment.GetEnvironmentVariable(RuntimeClock.HookEnvironmentVariable)

    // The filter receives values, not configuration; no caller supplies names to this path.
    internal func RefreshRedaction(accept Action[string]) {
        for name in []string{
            "GALAXY_PROVIDER_API_KEY", "GALAXY_PROVIDER_API_KEY_COMMAND", "GALAXY_PROVIDER_BEARER_TOKEN",
            "GALAXY_PROVIDER_HEADERS", "ANTHROPIC_API_KEY", "OPENAI_API_KEY", "OPENAI_BASE_URL",
            "AZURE_OPENAI_API_KEY", "AZURE_OPENAI_API_ENDPOINT", "AZURE_OPENAI_KEY_VAULT_URI",
            "AZURE_OPENAI_KEY_VAULT_SECRET_NAME", "GITHUB_TOKEN", "GH_TOKEN", "GITHUB_PERSONAL_ACCESS_TOKEN",
            "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN"
        } {
            if let value = Environment.GetEnvironmentVariable(name) {
                if value.Length != 0 {
                    accept(value)
                }
            }
        }
    }

    // Containment passes a child environment through without interpreting it as runtime configuration.
    internal func InheritForChild(fileName string) IEnumerable[KeyValuePair[string, string?]] ->
        ProcessStartInfo(fileName).Environment

    internal func SetChildEnvironment(start ProcessStartInfo, values IReadOnlyDictionary[string, string?]) {
        let target = start.Environment
        target.Clear()
        for entry in values {
            target[entry.Key] = entry.Value
        }
    }
}
