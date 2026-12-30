package Galaxy.Sdk

import Galaxy.Base.Strings
import Galaxy.Contracts
import System
import System.Collections.Generic
import System.Text.Json
import System.Text.Json.Nodes
import System.Threading
import System.Threading.Tasks

internal sealed class SdkSessionConfiguration {
    private let supplied JsonElement
    private let effective JsonElement
    internal let RequestedId string?
    internal let OnEvent Action[SessionEvent]?
    internal let OnUserInputRequest Func[JsonElement?, CancellationToken, Task[JsonElement]]?

    internal init(config SessionConfig, defaults GalaxyClientOptions? = nil) {
        if config == nil { throw ArgumentNullException(nameof(config)) }
        let available = config.AvailableTools
        if available == nil && defaults?.DefaultAvailableTools == nil {
            throw ArgumentException("Specify a tool policy; an empty list allows no tools.", nameof(SessionConfig.AvailableTools))
        }
        let model = config.Model
        let provider = config.Provider
        let providers = config.Providers
        let models = config.Models
        if provider != nil && string.IsNullOrWhiteSpace(model) {
            throw ArgumentException(InterfaceStrings.Format("SX-017"), "model")
        }
        let wire = SessionCreateParams{
            Model: model,
            SessionId: config.WireSessionId,
            Tools: CopyTools(config.Tools),
            AvailableTools: if available != nil { List[string](available) } else { nil },
            ExcludedTools: if let excluded = config.ExcludedTools { List[string](excluded) } else { nil },
            SystemMessage: config.SystemMessage?.ToWire(),
            WorkingDirectory: config.WorkingDirectory,
            Streaming: config.Streaming,
            IncludeSubAgentStreamingEvents: config.SubAgentStreamingOverride,
            Provider: provider?.ToWire() ?? default(JsonElement),
            Providers: if providers != nil { List[NamedProvider](providers) } else { nil },
            Models: if models != nil { List[ProviderModel](models) } else { nil },
            EnableConfigDiscovery: config.EnableConfigDiscovery,
            EnableEnvironmentContext: config.EnableEnvironmentContext,
            ShellInitProfile: if let profile = config.ShellInitProfile { SessionCreateParamsShellInitProfile(ShellProfile(profile)) } else { nil },
            ShellProcessFlags: ShellFlags(config.ShellProcessFlags),
            ShellToolProcessFlags: ShellFlags(config.ShellToolProcessFlags)
        }
        supplied = JsonSerializer.SerializeToElement(wire, RpcJsonContext.Default.SessionCreateParams)
        ApplyDefaults(wire, defaults)
        effective = JsonSerializer.SerializeToElement(wire, RpcJsonContext.Default.SessionCreateParams)
        RequestedId = config.WireSessionId.Value
        if let client = defaults {
            if !client.Experimental { RequireStable() }
        }
        OnEvent = config.OnEvent
        OnUserInputRequest = config.OnUserInputRequest
    }

    private func RequireStable() {
        let fields = List[string]()
        if let experimental = ContractExperimentalFieldsTable.LookupIncoming("session.create") {
            for path in experimental {
                if ContainsPath(effective, path, 0) { fields.Add(path) }
            }
        }
        if fields.Count != 0 { throw ExperimentalNotEnabledException("session.create", fields) }
    }

    internal func CreateParameters() SessionCreateParams ->
        JsonSerializer.Deserialize(effective, RpcJsonContext.Default.SessionCreateParams)!!

    private func ApplyDefaults(wire SessionCreateParams, defaults GalaxyClientOptions?) {
        if wire.AvailableTools == nil {
            if let available = defaults?.DefaultAvailableTools { wire.AvailableTools = List[string](available) }
        }
        if UseProviderDefaults(wire) {
            if let providers = defaults?.Providers { wire.Providers = List[NamedProvider](providers) }
            if let models = defaults?.Models { wire.Models = List[ProviderModel](models) }
        }
        wire.IncludeSubAgentStreamingEvents = wire.IncludeSubAgentStreamingEvents ?? true
        wire.EnvValueMode = SdkSessionWire.DirectEnvValueMode
    }

    internal func CreatePayload(id string) JsonElement {
        let wire = CreateParameters()
        wire.SessionId = OptionalSessionCreateParamsSessionId(id)
        RejectBareWildcard(wire.AvailableTools, nameof(SessionConfig.AvailableTools))
        RejectBareWildcard(wire.ExcludedTools, nameof(SessionConfig.ExcludedTools))
        return JsonSerializer.SerializeToElement(wire, RpcJsonContext.Default.SessionCreateParams)
    }

    // The whole-session provider requires an explicit model even on cold resume.
    // This is the common field projection, not a session.resume request.
    internal func ResupplyParameters() SessionCreateParams {
        let wire = ReadSupplied()
        wire.SessionId = default(OptionalSessionCreateParamsSessionId)
        if wire.Provider.ValueKind == JsonValueKind.Undefined { wire.Model = nil }
        wire.WorkingDirectory = nil
        return wire
    }

    private func ReadSupplied() SessionCreateParams ->
        JsonSerializer.Deserialize(supplied, RpcJsonContext.Default.SessionCreateParams)!!

    shared {
        internal func ShellProfile(profile ShellInitProfile) string -> switch profile {
            case ShellInitProfile.None: "none"
            case ShellInitProfile.NonInteractive: "non-interactive"
            default: throw ArgumentOutOfRangeException(nameof(profile))
        }

        internal func ShellFlags(flags IReadOnlyList[string]?) JsonElement {
            if flags == nil { return default(JsonElement) }
            let values = JsonArray()
            let nodes IList[JsonNode?] = values
            for flag in flags { nodes.Add(JsonValue.Create(flag)) }
            // A flat array of strings needs only one level of nesting.
            return JsonElement.Parse(values.ToJsonString(), JsonDocumentOptions{MaxDepth: 1})
        }

        private func ContainsPath(value JsonElement, path string, index int32) bool {
            if value.ValueKind == JsonValueKind.Array {
                for item in value.EnumerateArray() {
                    if ContainsPath(item, path, index) { return true }
                }
                return false
            }
            if value.ValueKind != JsonValueKind.Object { return false }
            let separator = path.IndexOf('.', index)
            if separator < 0 {
                return value.TryGetProperty(index == 0 ? path : path.Substring(index), out let _)
            }
            return value.TryGetProperty(path.Substring(index, separator - index), out let child) &&
                ContainsPath(child, path, separator + 1)
        }

        private func UseProviderDefaults(wire SessionCreateParams) bool ->
            wire.Provider.ValueKind == JsonValueKind.Undefined && wire.Providers == nil && wire.Models == nil

        internal func SnapshotProviderDefaults(source GalaxyClientOptions, target GalaxyClientOptions) {
            if source.Providers == nil && source.Models == nil { return }
            let wire = SessionCreateParams{
                Providers: if let providers = source.Providers { List[NamedProvider](providers) } else { nil },
                Models: if let models = source.Models { List[ProviderModel](models) } else { nil }
            }
            let copy = JsonSerializer.Deserialize(JsonSerializer.SerializeToElement(wire, RpcJsonContext.Default.SessionCreateParams),
                RpcJsonContext.Default.SessionCreateParams)!!
            target.Providers = copy.Providers
            target.Models = copy.Models
        }

        private func RejectBareWildcard(patterns List[string]?, parameter string) {
            if patterns != nil && patterns.Contains("*") {
                throw ArgumentException("Use builtin:*, mcp:* or custom:* instead of the bare * tool pattern.", parameter)
            }
        }

        private func CopyTools(tools IReadOnlyList[JsonElement]?) List[JsonElement]? {
            if tools == nil { return nil }
            let result = List[JsonElement](tools.Count)
            for tool in tools {
                if tool.ValueKind != JsonValueKind.Object {
                    throw ArgumentException("Tool declarations must be JSON objects.", nameof(SessionConfig.Tools))
                }
                result.Add(tool)
            }
            return result
        }
    }
}

internal shared class SdkSessionWire {
    internal const DirectEnvValueMode string = "direct"

    // At the session root the generated contract instead uses workingDirectory.
    internal func WriteMcpOrHookCwd(target JsonObject, workingDirectory string?) {
        if workingDirectory != nil { target["cwd"] = JsonValue.Create(workingDirectory) }
    }

    internal func WriteLargeOutputDirectory(target JsonObject, outputDirectory string?) {
        if outputDirectory != nil { target["outputDir"] = JsonValue.Create(outputDirectory) }
    }

    internal func WriteResumeEventSuppression(target JsonObject, suppressResumeEvent bool?) {
        if let suppress = suppressResumeEvent { target["disableResume"] = JsonValue.Create(suppress) }
    }

    internal func WriteExperimentalMode(target JsonObject, enableExperimentalMode bool?) {
        if let enabled = enableExperimentalMode { target["isExperimentalMode"] = JsonValue.Create(enabled) }
    }

    internal func WriteCallbackFlags(target JsonObject, bearerTokenProvider bool = false, skillProvider bool = false,
                                     memoryStore bool = false, memoryStoreList bool = false, documentationHandler bool = false) {
        if bearerTokenProvider { target["hasBearerTokenProvider"] = JsonValue.Create(true) }
        if skillProvider { target["hasSkillProvider"] = JsonValue.Create(true) }
        if memoryStore { target["hasMemoryStore"] = JsonValue.Create(true) }
        if memoryStoreList { target["hasMemoryStoreList"] = JsonValue.Create(true) }
        if documentationHandler { target["hasDocumentationHandler"] = JsonValue.Create(true) }
    }

    internal func UseServerSendAndWait(features IReadOnlyList[string]) bool {
        for feature in features {
            if string.Equals(feature, "sendAndWait", StringComparison.Ordinal) { return true }
        }
        return false
    }
}
