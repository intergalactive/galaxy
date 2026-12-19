package Galaxy.Base.Configuration

import Galaxy.Base.Concurrency
import System

internal interface IRedactionEnvironmentSink {
    func RegisterSecretValue(value string);
}

internal shared class OperationalKnobEnvironment {
    private let redactionSink SetOnce[IRedactionEnvironmentSink] = SetOnce[IRedactionEnvironmentSink]()

    internal func Read(name string) string? {
        return switch name {
            case "GALAXY_CONNECTION_TOKEN", "GALAXY_RUNTIME_PROCESS_FILE_LOGGING",
                 "GALAXY_ASKPASS_ENDPOINT", "GALAXY_MCP_BRIDGE_ENDPOINT",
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

    internal func TryRegisterRedactionSink(sink IRedactionEnvironmentSink) bool {
        ArgumentNullException.ThrowIfNull(sink)
        return redactionSink.TrySet(sink)
    }

    internal func TriggerRedactionRefresh() {
        if !redactionSink.TryGet(out let sink) {
            return
        }
        for name in []string{
            "GALAXY_PROVIDER_API_KEY", "GALAXY_PROVIDER_API_KEY_COMMAND", "GALAXY_PROVIDER_BEARER_TOKEN",
            "GALAXY_PROVIDER_HEADERS", "ANTHROPIC_API_KEY", "OPENAI_API_KEY", "OPENAI_BASE_URL",
            "AZURE_OPENAI_API_KEY", "AZURE_OPENAI_API_ENDPOINT", "AZURE_OPENAI_KEY_VAULT_URI",
            "AZURE_OPENAI_KEY_VAULT_SECRET_NAME", "GITHUB_TOKEN", "GH_TOKEN", "GITHUB_PERSONAL_ACCESS_TOKEN",
            "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN"
        } {
            if let value = Environment.GetEnvironmentVariable(name) {
                if value.Length != 0 {
                    sink.RegisterSecretValue(value)
                }
            }
        }
    }
}
