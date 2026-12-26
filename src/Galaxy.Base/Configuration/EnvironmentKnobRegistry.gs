package Galaxy.Base.Configuration

import Galaxy.Base.Time
import System
import System.Collections.Generic
import System.Collections.Immutable

public enum EnvironmentVariableClass {
    Knob
}

public enum EnvironmentKnobQualifier {
    None,
    LaunchSecret,
    StandardNetwork,
    TestHook
}

public class EnvironmentKnobDefinition {
    public let Name string
    public let FallbackName string?
    public let Class EnvironmentVariableClass = EnvironmentVariableClass.Knob
    public let Qualifier EnvironmentKnobQualifier
    public let DefaultDescription string
    public let Description string
    internal let IsProxyUrl bool

    internal init(
        name string,
        defaultDescription string,
        description string,
        qualifier EnvironmentKnobQualifier = EnvironmentKnobQualifier.None,
        fallbackName string? = nil,
        isProxyUrl bool = false
    ) {
        Name = name
        DefaultDescription = defaultDescription
        Description = description
        Qualifier = qualifier
        FallbackName = fallbackName
        IsProxyUrl = isProxyUrl
    }
}

public class EnvironmentKnobRead {
    public let Name string
    public let Present bool
    public let Sequence int32
    public let TimestampUtc DateTimeOffset
    public let CallerTag string

    internal init(name string, present bool, order int32, timestampUtc DateTimeOffset, callerTag string) {
        Name = name
        Present = present
        Sequence = order
        TimestampUtc = timestampUtc
        CallerTag = callerTag
    }
}

public class EnvironmentKnobAuditSnapshot {
    public let Reads ImmutableArray[EnvironmentKnobRead]
    public let DroppedCount int64
    public prop Overflowed bool -> DroppedCount > 0L

    internal init(reads ImmutableArray[EnvironmentKnobRead], droppedCount int64) {
        Reads = reads
        DroppedCount = droppedCount
    }
}

internal interface IEnvironmentKnobSource {
    func Read(name string) string?;
    func TakeConnectionToken() string?;
}

public class EnvironmentKnobRegistry {
    internal const SystemProxyName string = "GALAXY_SYSTEM_PROXY"
    internal const NativeHttpTimeoutName string = "GALAXY_NATIVE_HTTP_TIMEOUT_MS"
    internal const LlmResponseMaxBytesName string = "GALAXY_LLM_RESPONSE_MAX_BYTES"
    internal const ThinkingDisplayUpdatesName string = "THINKING_DISPLAY_UPDATES"

    shared {
        internal func IsEnabledValue(value string?) bool -> value == "1" || value == "true"

        internal func NormalizeProxyUrl(value string) string {
            let proxy = value.Trim()
            if proxy.StartsWith("//", StringComparison.Ordinal) { return "http:$proxy" }
            // A host:port is not a scheme, even if Uri parses its host as one.
            let separator = proxy.IndexOf("://", StringComparison.Ordinal)
            if separator > 0 && Uri.CheckSchemeName(proxy.Substring(0, separator)) {
                return proxy
            }
            return "http://$proxy"
        }

        private let connectionToken EnvironmentKnobDefinition = EnvironmentKnobDefinition(
            OperationalKnobEnvironment.ConnectionTokenName, "unset/empty = no gate", "TCP launch authentication token.",
            EnvironmentKnobQualifier.LaunchSecret
        )
        private let fileLogging EnvironmentKnobDefinition = EnvironmentKnobDefinition(
            "GALAXY_RUNTIME_PROCESS_FILE_LOGGING", "unset", "Only the exact value '1' enables process file logging."
        )
        private let processLogFile EnvironmentKnobDefinition = EnvironmentKnobDefinition(
            "GALAXY_PROCESS_LOG_FILE", "unset", "Parent-selected canonical process log file."
        )
        private let debug EnvironmentKnobDefinition = EnvironmentKnobDefinition(
            "DEBUG", "off", "The values '1' and 'true' force debug in the file logger."
        )
        private let agentDebug EnvironmentKnobDefinition = EnvironmentKnobDefinition(
            "GALAXY_AGENT_DEBUG", "off", "The values '1' and 'true' force debug in the file logger."
        )
        private let httpsProxy EnvironmentKnobDefinition = EnvironmentKnobDefinition(
            "https_proxy", "unset", "HTTPS proxy URL; lowercase wins and missing schemes default to http://.",
            EnvironmentKnobQualifier.StandardNetwork, "HTTPS_PROXY", isProxyUrl: true
        )
        private let httpProxy EnvironmentKnobDefinition = EnvironmentKnobDefinition(
            "http_proxy", "unset", "HTTP proxy URL; lowercase wins and missing schemes default to http://.",
            EnvironmentKnobQualifier.StandardNetwork, "HTTP_PROXY", isProxyUrl: true
        )
        private let noProxy EnvironmentKnobDefinition = EnvironmentKnobDefinition(
            "no_proxy", "unset", "Proxy bypass rules; lowercase wins.", EnvironmentKnobQualifier.StandardNetwork, "NO_PROXY"
        )
        private let systemProxy EnvironmentKnobDefinition = EnvironmentKnobDefinition(
            SystemProxyName, "on", "Disable OS proxy discovery with 0 or false; environment proxies still apply.",
            EnvironmentKnobQualifier.StandardNetwork
        )
        private let nodeExtraCerts EnvironmentKnobDefinition = EnvironmentKnobDefinition(
            "NODE_EXTRA_CA_CERTS", "unset", "Additional PEM trust bundle.", EnvironmentKnobQualifier.StandardNetwork
        )
        private let sslCertFile EnvironmentKnobDefinition = EnvironmentKnobDefinition(
            "SSL_CERT_FILE", "unset", "PEM trust bundle replacing platform roots.", EnvironmentKnobQualifier.StandardNetwork
        )
        private let sslCertDir EnvironmentKnobDefinition = EnvironmentKnobDefinition(
            "SSL_CERT_DIR", "unset", "PEM trust directories replacing platform roots.", EnvironmentKnobQualifier.StandardNetwork
        )
        private let curlCertBundle EnvironmentKnobDefinition = EnvironmentKnobDefinition(
            "CURL_CA_BUNDLE", "unset", "Additional PEM trust bundle.", EnvironmentKnobQualifier.StandardNetwork
        )
        private let tmpDir EnvironmentKnobDefinition = EnvironmentKnobDefinition(
            "TMPDIR", "unset", "Sandbox-granted private temporary directory."
        )
        private let proxySpn EnvironmentKnobDefinition = EnvironmentKnobDefinition(
            "GALAXY_PROXY_KERBEROS_SPN", "unset", "Explicit Kerberos service principal for the standalone proxy."
        )
        private let nativeHttpTimeout EnvironmentKnobDefinition = EnvironmentKnobDefinition(
            NativeHttpTimeoutName, "600000", "Provider HTTP response headers timeout in milliseconds."
        )
        private let llmResponseMaxBytes EnvironmentKnobDefinition = EnvironmentKnobDefinition(
            LlmResponseMaxBytesName, "134217728", "Maximum provider response size in bytes."
        )
        private let termProgram EnvironmentKnobDefinition = EnvironmentKnobDefinition(
            "TERM_PROGRAM", "unset", "Optional terminal identification for provider User-Agent metadata."
        )
        private let thinkingDisplayUpdates EnvironmentKnobDefinition = EnvironmentKnobDefinition(
            ThinkingDisplayUpdatesName, "off", "The values '1' and 'true' enable Anthropic progress-update display."
        )
        private let localServerPath EnvironmentKnobDefinition = EnvironmentKnobDefinition(
            "LLAMACPP_SERVER_PATH", "unset", "Path to the managed llama-server binary."
        )
        private let disableWebSocketResponses EnvironmentKnobDefinition = EnvironmentKnobDefinition(
            "GALAXY_DISABLE_WEBSOCKET_RESPONSES", "false", "Force HTTP when a provider selects WebSocket Responses."
        )
        private let backgroundCompactionThreshold EnvironmentKnobDefinition = EnvironmentKnobDefinition(
            "GALAXY_BACKGROUND_COMPACTION_THRESHOLD", "0.8", "Background compaction threshold."
        )
        private let bufferExhaustionThreshold EnvironmentKnobDefinition = EnvironmentKnobDefinition(
            "GALAXY_BUFFER_EXHAUSTION_THRESHOLD", "0.95", "Buffer exhaustion threshold."
        )
        private let adaptivePromptCacheTtl EnvironmentKnobDefinition = EnvironmentKnobDefinition(
            "ANTHROPIC_ADAPTIVE_PROMPT_CACHE_TTL", "full", "Adaptive prompt cache TTL level."
        )
        private let webSocketMaxConnectionAge EnvironmentKnobDefinition = EnvironmentKnobDefinition(
            "GALAXY_WEBSOCKET_MAX_CONNECTION_AGE_SECS", "3300", "Maximum WebSocket connection age in seconds."
        )
        private let disableWebSocketHttpFallback EnvironmentKnobDefinition = EnvironmentKnobDefinition(
            "GALAXY_DISABLE_WEBSOCKET_HTTP_FALLBACK", "false", "Disable same-dispatch HTTP fallback."
        )
        private let disableResponsesReplaySanitation EnvironmentKnobDefinition = EnvironmentKnobDefinition(
            "GALAXY_DISABLE_RESPONSES_REPLAY_SANITATION", "false", "Disable Responses replay sanitation."
        )
        private let testClock EnvironmentKnobDefinition = EnvironmentKnobDefinition(
            RuntimeClock.HookEnvironmentVariable, "unset = system clock",
            "Child clock hook endpoint; rejected when test hooks are not compiled in.", EnvironmentKnobQualifier.TestHook
        )
        private let toolKnobs []EnvironmentKnobDefinition = []EnvironmentKnobDefinition{
            EnvironmentKnobDefinition("GALAXY_BASH_PATH", "unset", "Override the agent Bash executable."),
            EnvironmentKnobDefinition("USE_BUILTIN_RIPGREP", "true", "Append the bundled ripgrep directory to shell PATH."),
            EnvironmentKnobDefinition("GALAXY_LARGE_OUTPUT_THRESHOLD_BYTES", "20480", "Default tool output spill threshold in bytes."),
            EnvironmentKnobDefinition("GALAXY_KEEP_TEMP_FILES", "off", "Keep temporary tool output after session close."),
            EnvironmentKnobDefinition("PATH", "unset", "Executable search path for prepared prompt context."),
            EnvironmentKnobDefinition("HOME", "unset", "Unix home directory for prepared prompt context."),
            EnvironmentKnobDefinition("USERPROFILE", "unset", "Windows home directory for prepared prompt context."),
            EnvironmentKnobDefinition("GH_HOST", "unset", "GitHub CLI host for prepared prompt context.")
        }

        public let Entries ImmutableArray[EnvironmentKnobDefinition] = ImmutableArray.CreateRange(
            []EnvironmentKnobDefinition{connectionToken, fileLogging, processLogFile, debug, agentDebug,
                httpsProxy, httpProxy, noProxy, systemProxy, nodeExtraCerts, sslCertFile, sslCertDir, curlCertBundle,
                tmpDir, proxySpn, nativeHttpTimeout, llmResponseMaxBytes, localServerPath, disableWebSocketResponses,
                backgroundCompactionThreshold, bufferExhaustionThreshold, adaptivePromptCacheTtl, webSocketMaxConnectionAge,
                disableWebSocketHttpFallback, disableResponsesReplaySanitation, termProgram, thinkingDisplayUpdates, testClock}
        ).AddRange(toolKnobs)
        private let lookup Dictionary[string, EnvironmentKnobDefinition] = BuildLookup()

        public let Process EnvironmentKnobRegistry = ForProcess()
        internal func ForProcess() EnvironmentKnobRegistry -> EnvironmentKnobRegistry(ProcessEnvironmentSource(), TimeProvider.System)

        public func IsRegistered(name string) bool -> lookup.ContainsKey(name)

        public func GetDefinition(name string) EnvironmentKnobDefinition {
            ArgumentException.ThrowIfNullOrWhiteSpace(name, "name")
            if lookup.TryGetValue(name, out let definition) {
                return definition
            }
            throw InvalidOperationException("Environment knob '$name' is not registered.")
        }

        private func BuildLookup() Dictionary[string, EnvironmentKnobDefinition] {
            let entries = Dictionary[string, EnvironmentKnobDefinition](StringComparer.Ordinal)
            for entry in Entries {
                entries.Add(entry.Name, entry)
                if let fallback = entry.FallbackName {
                    entries.Add(fallback, entry)
                }
            }
            return entries
        }
    }

    private let gate object = Object()
    private let reads List[EnvironmentKnobRead] = List[EnvironmentKnobRead]()
    private let source IEnvironmentKnobSource
    private let clock TimeProvider
    private let auditCapacity int32
    private var droppedCount int64 = 0L

    internal init(source IEnvironmentKnobSource, clock TimeProvider, auditCapacity int32 = 4096) {
        ArgumentOutOfRangeException.ThrowIfNegativeOrZero(auditCapacity, "auditCapacity")
        this.source = source
        this.clock = clock
        this.auditCapacity = auditCapacity
    }

    // Tests that assert on the process-wide audit start from an empty, uncapped window.
    internal func ResetAudit() {
        lock gate {
            reads.Clear()
            droppedCount = 0L
        }
    }

    public func SnapshotReads() EnvironmentKnobAuditSnapshot {
        lock gate {
            return EnvironmentKnobAuditSnapshot(ImmutableArray.CreateRange(reads), droppedCount)
        }
    }

    public func ReadConnectionToken() string? {
        return TokenOrNone(ReadExact(connectionToken.Name, "ReadConnectionToken"))
    }

    // Executable startup only; an in-process host must not modify its caller's environment.
    public func TakeConnectionToken() string? {
        lock gate {
            let value = source.TakeConnectionToken()
            RecordReadLocked(connectionToken.Name, value != nil, "TakeConnectionToken")
            return TokenOrNone(value)
        }
    }

    public func ReadRuntimeProcessFileLogging() bool {
        return ReadExact(fileLogging.Name, "ReadRuntimeProcessFileLogging") == "1"
    }

    public func ReadProcessLogFile() string? -> ReadExact(processLogFile.Name, "ReadProcessLogFile")

    public func ReadDebug() bool -> IsEnabledValue(ReadExact(debug.Name, "ReadDebug"))

    public func ReadAgentDebug() bool -> IsEnabledValue(ReadExact(agentDebug.Name, "ReadAgentDebug"))

    public func ReadHttpsProxy() string? -> ReadProxy(httpsProxy, "ReadHttpsProxy")

    public func ReadHttpProxy() string? -> ReadProxy(httpProxy, "ReadHttpProxy")

    internal func ReadNativeHttpTimeout() string? -> ReadExact(nativeHttpTimeout.Name, "ReadNativeHttpTimeout")

    internal func ReadLlmResponseMaxBytes() string? -> ReadExact(llmResponseMaxBytes.Name, "ReadLlmResponseMaxBytes")

    internal func ReadTermProgram() string? -> ReadExact(termProgram.Name, "ReadTermProgram")

    internal func ReadThinkingDisplayUpdates() string? -> ReadExact(thinkingDisplayUpdates.Name, "ReadThinkingDisplayUpdates")

    internal func ReadFetchEnvironment(name string) string? {
        if GetDefinition(name).Qualifier != EnvironmentKnobQualifier.StandardNetwork {
            throw ArgumentException("Expected a network environment knob.", nameof(name))
        }
        return ReadExact(name, "ReadFetchEnvironment")
    }

    public func ReadTmpDir() string? -> ReadExact(tmpDir.Name, "ReadTmpDir")

    internal func ReadTestClock() string? -> ReadExact(testClock.Name, "ReadTestClock")

    internal func ReadExact(name string) string? -> ReadExact(name, "ReadExact")

    private func ReadExact(name string, callerTag string) string? {
        lock gate {
            return ReadLocked(name, callerTag)
        }
    }

    private func ReadLocked(name string, callerTag string) string? {
        let _ = GetDefinition(name)
        let value = source.Read(name)
        RecordReadLocked(name, value != nil, callerTag)
        return value
    }

    private func RecordReadLocked(name string, present bool, callerTag string) {
        if reads.Count == auditCapacity {
            droppedCount += 1L
            return
        }
        reads.Add(EnvironmentKnobRead(name, present, reads.Count + 1, clock.GetUtcNow(), callerTag))
    }

    private func ReadProxy(definition EnvironmentKnobDefinition, callerTag string) string? {
        lock gate {
            var value = ReadLocked(definition.Name, callerTag)
            if string.IsNullOrWhiteSpace(value) {
                if let fallback = definition.FallbackName {
                    value = ReadLocked(fallback, callerTag)
                }
            }
            if value == nil || string.IsNullOrWhiteSpace(value) {
                return nil
            }
            return NormalizeProxyUrl(value)
        }
    }

    private func TokenOrNone(value string?) string? -> if string.IsNullOrEmpty(value) { nil } else { value }

    private class ProcessEnvironmentSource : IEnvironmentKnobSource {
        public func Read(name string) string? -> OperationalKnobEnvironment.Read(name)

        public func TakeConnectionToken() string? -> OperationalKnobEnvironment.TakeConnectionToken()
    }
}
