package Galaxy.Sdk

import Galaxy.Base.Strings
import Galaxy.Contracts
import System
import System.Collections.Generic
import System.Text.Json
import System.Text.Json.Nodes

internal sealed class SdkSessionConfiguration {
    private let supplied JsonElement
    internal let OnEvent Action[SessionEvent]?

    internal init(config SessionConfig) {
        if config == nil { throw ArgumentNullException(nameof(config)) }
        let available = config.AvailableTools ??
            throw ArgumentException("Specify a tool policy; an empty list allows no tools.", nameof(SessionConfig.AvailableTools))
        let model = config.Model
        let provider = config.Provider
        if provider != nil && string.IsNullOrWhiteSpace(model) {
            throw ArgumentException(InterfaceStrings.Format("SX-017"), "model")
        }
        let wire = SessionCreateParams{
            Model: model,
            SessionId: config.WireSessionId,
            Tools: CopyTools(config.Tools),
            AvailableTools: List[string](available),
            ExcludedTools: if let excluded = config.ExcludedTools { List[string](excluded) } else { nil },
            SystemMessage: config.SystemMessage?.ToWire(),
            WorkingDirectory: config.WorkingDirectory,
            Streaming: config.Streaming,
            IncludeSubAgentStreamingEvents: config.SubAgentStreamingOverride,
            Provider: provider?.ToWire() ?? default(JsonElement)
        }
        supplied = JsonSerializer.SerializeToElement(wire, RpcJsonContext.Default.SessionCreateParams)
        OnEvent = config.OnEvent
    }

    internal func CreateParameters() SessionCreateParams {
        let wire = ReadSupplied()
        wire.IncludeSubAgentStreamingEvents = wire.IncludeSubAgentStreamingEvents ?? true
        wire.EnvValueMode = SdkSessionWire.DirectEnvValueMode
        return wire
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
