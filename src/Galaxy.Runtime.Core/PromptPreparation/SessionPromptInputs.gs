package Galaxy.Runtime.Core.PromptPreparation

import Galaxy.Base
import Galaxy.Base.Concurrency
import Galaxy.Base.Configuration
import Galaxy.Base.Protocol
import Galaxy.Base.Tools
import Galaxy.Runtime.Core.Events
import Galaxy.Runtime.Core.Providers
import System
import System.Buffers
import System.Collections.Generic
import System.Collections.Immutable
import System.Linq
import System.Text.Json
import System.Text.Json.Nodes
import System.Threading
import System.Threading.Tasks

internal sealed class McpDiscoveryChurnException : InvalidOperationException {
    internal init() : base("External tool definitions kept changing during MCP discovery. Retry after tool updates settle.") {}
}

internal sealed class SessionPromptInputs(session LiveSession, options JsonElement,
                                        readKnob Func[string, string?], windowsFlavor bool? = nil,
                                        freezePhaseTools bool = false) {
    private const MaxMcpDiscoveryAttempts int32 = 3

    internal class Configuration(options JsonElement) {
        internal let Options JsonElement = options
        internal let SystemMessage JsonElement = CopyOption(options, "systemMessage")
        internal let RequestedTools JsonElement = CopyOption(options, "requestedTools")
        internal let ExternalToolsDigest string? = Digest(Member(options, "tools"))
        internal let Features SessionCreateFeatures = SessionCreate.ReadFeatures(options)
    }

    private var current Configuration = Configuration(SessionCreate.MergePromptOptions(default(JsonElement), options))

    internal func PrepareResume(options JsonElement) Configuration ->
        Configuration(SessionCreate.MergePromptOptions(Volatile.Read(in current).Options, options))

    internal func CommitResume(configuration Configuration) -> Volatile.Write(ref current, configuration)

    internal func FinalHistory(initial ModelIdentity?) RunHistoryShape? {
        let owner = session.Scope
        let selected = owner.ModelSelection.Identity
        if selected == initial || selected == nil { return nil }
        let model = owner.Providers.BindModel(selected)
        guard let key = model.Provider else { return nil }
        let provider = owner.Providers.Resolve(key)
        let config = provider.Configuration
        let row = provider.FindRow(model)
        let policy = config.ResolvePolicy(model.BehaviorId, nil, row, owner.FeatureFlags.Snapshot())
        let route = ProviderPlanning.Route(config.Binding, policy.Capabilities)
        guard let wire = route.ClientKind else { return nil }
        let oldKey = if initial != nil { owner.Providers.BindModel(initial).Provider } else { nil }
        return RunHistoryShape(config.HistoryOptions(wire, model, policy, owner.Providers.FindProviderType, row),
            oldKey != key, () -> owner.ModelSelection.Identity == selected)
    }

    internal async func CaptureAsync(work TurnRunWork, flagSnapshot FeatureFlagSnapshot?,
                                     runStart PromptCapture?, token CancellationToken) Task[PromptCapture] {
        using let owner = LockOwnerScope.Enter()
        var attempts = 0
        for {
            var configuration SessionToolConfiguration
            {
                let pending = session.StateLock.AcquireReadAsync(Timeout.InfiniteTimeSpan, token)
                using let read = await pending.ConfigureAwait(false)
                lock session.Scope.Engine.SessionGate {
                    token.ThrowIfCancellationRequested()
                    configuration = session.Tools.ReadConfiguration(session)
                    if !(configuration.Inputs?.HasMcpDiscovery ?? false) {
                        return CaptureLocked(work, flagSnapshot, runStart, configuration, configuration.Inputs)
                    }
                }
            }
            // Host discovery can synchronously reenter session operations.
            let snapshot = configuration.Inputs!!
            let discovered = snapshot.DiscoverMcp()
            attempts++
            token.ThrowIfCancellationRequested()
            let pending = session.StateLock.AcquireReadAsync(Timeout.InfiniteTimeSpan, token)
            using let read = await pending.ConfigureAwait(false)
            lock session.Scope.Engine.SessionGate {
                token.ThrowIfCancellationRequested()
                let latest = session.Tools.ReadConfiguration(session)
                let inputs = latest.Inputs
                if inputs == nil || !inputs.HasMcpDiscovery {
                    return CaptureLocked(work, flagSnapshot, runStart, latest, inputs)
                }
                if inputs.MatchesMcpDiscovery(snapshot) {
                    return CaptureLocked(work, flagSnapshot, runStart, latest, inputs, discovered)
                }
                if attempts == MaxMcpDiscoveryAttempts { throw McpDiscoveryChurnException() }
            }
        }
    }

    private func CaptureLocked(work TurnRunWork, flagSnapshot FeatureFlagSnapshot?,
                               runStart PromptCapture?, toolConfiguration SessionToolConfiguration,
                               toolInputs SessionToolInputs?, discoveredMcp ImmutableArray[SessionTool] =
                                   default(ImmutableArray[SessionTool])) PromptCapture {
        let currentOptions = Volatile.Read(in current)
        let config = currentOptions.SystemMessage
        let requestedTools = currentOptions.RequestedTools
        let features = currentOptions.Features
        let owner = session.Scope
        let selected = owner.ModelSelection.Identity
        let effective = if runStart != nil { runStart.Model } else { owner.Providers.BindRunModel(selected, work.Config.Model) }
        session.Tools.EffectiveModel = effective
        let model = if effective != nil { owner.Providers.BoundCatalogModel(effective) } else { nil }
        let sessionMode = session.Mode.Current.ToString().ToLowerInvariant()
        let mode = if runStart?.SessionMode != nil && runStart.SessionMode != sessionMode { sessionMode }
            else { work.AgentMode ?? sessionMode }
        let revision = session.Tools.ExternalRevision
        let frozen = runStart?.ToolSnapshot
        let toolSnapshotInputs = if frozen == nil { toolInputs } else if frozen.ExternalRevision != revision {
            frozen.Inputs.WithExternal(session.Tools.ExternalReplacementTools)
        } else { frozen.Inputs }
        let capturedTools = if discoveredMcp.IsDefault { toolSnapshotInputs }
            else { toolSnapshotInputs?.WithDiscoveredMcp(discoveredMcp) }
        let providerConfig = model?.SystemMessage ?? default(JsonElement)
        let windows = windowsFlavor ?? OperatingSystem.IsWindows()
        let assembler = JsonObject()
        assembler["version"] = JsonValue.Create(BuildIdentity.Version)
        assembler["currentWorkingDirectory"] = JsonValue.Create(session.WorkingDirectory.Cwd ?? "")
        assembler["osType"] = JsonValue.Create(if windows { "windows" } else if OperatingSystem.IsMacOS() { "macos" } else { "linux" })
        assembler["isWindows"] = JsonValue.Create(windows)
        let directories = session.Settings.LiveOption("additionalDirectories")
        assembler["additionalDirectories"] = if directories.ValueKind == JsonValueKind.Array { Node(directories) }
            else { Strings(owner.Engine.PromptAdditionalDirectories) }
        let coauthor = session.Settings.LiveOption("coauthor")
        if coauthor.ValueKind == JsonValueKind.Object { assembler["coauthor"] = Node(coauthor) }
        assembler["modelId"] = JsonValue.Create(effective?.SelectionId)
        assembler["modelPolicyId"] = JsonValue.Create(effective?.BehaviorId)
        assembler["modelDisplayName"] = JsonValue.Create(model?.Entry.Name)
        assembler["hasInteractiveMode"] = JsonValue.Create(features.Capabilities.Contains("interactive-mode"))
        assembler["enableEnvironmentContext"] = Node(Member(features.Ambient, "enableEnvironmentContext"))
        // Only append text is rendered by the current assembler. Other layouts belong to later slices.
        let effectiveConfig = if providerConfig.ValueKind == JsonValueKind.Object { providerConfig } else { config }
        let appendMode = EventEmissionFields.Text(effectiveConfig, "mode")
        if appendMode == nil || appendMode == "append" {
            if let content = AppendText(Member(effectiveConfig, "content")) {
                assembler["systemMessageContent"] = JsonValue.Create(content)
            }
        }

        let trailer = JsonObject()
        trailer["sessionId"] = JsonValue.Create(session.Key.Id)
        if let name = session.Identity.CreatingClientName { trailer["clientName"] = JsonValue.Create(name) }
        let flags = JsonObject()
        for flag in (flagSnapshot ?? owner.FeatureFlags.Snapshot()).Values { flags[flag.Key] = JsonValue.Create(flag.Value) }
        let models = JsonArray()
        for available in owner.Providers.ListModels(includeHidden: true) {
            let row = JsonObject()
            row["identity"] = Model(available.Identity)
            row["displayName"] = JsonValue.Create(available.Entry.Name)
            row["available"] = JsonValue.Create(available.Executable)
            row["excluded"] = JsonValue.Create(available.Excluded)
            row["subagentOnly"] = JsonValue.Create(available.SubagentOnly)
            models.Insert(models.Count, row)
        }
        let externalToolsDigest = if let inputs = capturedTools {
            Digest(inputs.ExternalDefinitions)
        } else { currentOptions.ExternalToolsDigest }
        let tools = frozen?.Policy ?? toolConfiguration.Policy
        let configSources = Strings(owner.Engine.PromptConfigSources)
        let document = JsonObject()
        let variables = JsonObject()
        variables["gitCommitTrailer"] = trailer
        let working = JsonObject()
        working["trusted"] = JsonValue.Create(session.WorkingDirectory.Trusted)
        document["assembler"] = assembler
        document["variables"] = variables
        document["mode"] = JsonValue.Create(mode)
        document["workingDirectoryContext"] = working
        document["selectedModel"] = Model(selected)
        document["effectiveModel"] = Model(effective)
        document["models"] = models
        document["modelFamily"] = JsonValue.Create(owner.Settings.ModelFamily)
        document["featureFlags"] = flags
        document["capabilities"] = Strings(features.Capabilities.Distinct(StringComparer.Ordinal).OrderBy(name -> name, StringComparer.Ordinal))
        document["ambient"] = Node(features.Ambient)
        let allowLists = JsonArray()
        for list in tools.AllowLists { allowLists.Insert(allowLists.Count, Strings(list)) }
        document["allowTools"] = allowLists
        document["denyTools"] = Strings(tools.Excluded)
        var buildTools Func[SessionToolSurface]? = nil
        var toolSnapshot RunToolSnapshot? = nil
        if capturedTools != nil {
            let facts = frozen?.Facts ?? capturedTools.ResolveFacts(session, effective, windows)
            if freezePhaseTools { toolSnapshot = RunToolSnapshot(capturedTools, facts, tools, revision) }
            let root = session.AgentTree.Depth == 0
            let inputs = JsonObject()
            inputs["descriptors"] = JsonValue.Create(capturedTools.Fingerprint)
            inputs["offline"] = JsonValue.Create(facts.Offline)
            inputs["editingStyle"] = JsonValue.Create(facts.EditingStyle)
            inputs["searchName"] = JsonValue.Create(facts.SearchName)
            inputs["customTools"] = JsonValue.Create(facts.CustomTools)
            if facts.EditBatchingAblation { inputs["editBatchingAblation"] = JsonValue.Create(true) }
            document["toolInputs"] = inputs
            buildTools = () -> {
                let (surface, _) = capturedTools.Build(facts, tools, root, diagnostics: false)
                return surface
            }
        }
        document["requestedTools"] = Node(requestedTools)
        document["externalToolsDigest"] = JsonValue.Create(externalToolsDigest)
        document["systemMessageConfig"] = Node(config)
        document["providerSystemMessageConfig"] = Node(providerConfig)
        document["skipCustomInstructions"] = JsonValue.Create(session.Settings.SkipCustomInstructions)
        document["configSources"] = configSources
        document["environment"] = EnvironmentInputs(windows, readKnob)
        let buffer = ArrayBufferWriter[uint8]()
        using let writer = Utf8JsonWriter(buffer, JsonWriterOptions{MaxDepth: PreparedPromptCache.MaxDocumentDepth})
        writer.WriteStartObject()
        for field in document {
            writer.WritePropertyName(field.Key)
            let value JsonNode? = field.Value
            if value != nil { value.WriteTo(writer) } else { writer.WriteNullValue() }
        }
        writer.WritePropertyName("settings")
        // JsonNode.WriteTo cannot round-trip escaped isolated code units in opaque settings.
        let settings = OrderedDictionary[string, JsonElement](owner.Settings.Values, StringComparer.Ordinal)
        writer.WriteRawValue(PersistenceJson.Encode(settings, preserveNumbers: true), skipInputValidation: true)
        writer.WriteEndObject()
        writer.Flush()
        let userModel = if runStart != nil { runStart.UserModel } else if let key = effective?.Provider {
            let route = ProviderPlanning.Route(owner.Providers.Resolve(key).Configuration.Binding)
            let mimeTypes = model?.Entry.Capabilities?.Limits?.Vision?.SupportedMediaTypes ?? default(ImmutableArray[string])
            let vision = ReasoningPolicy.Capability(session.Settings.LiveOption("modelCapabilities"), "vision")
            UserMessageModel(route, mimeTypes, if vision.ValueKind is JsonValueKind.True or JsonValueKind.False {
                vision.GetBoolean()
            } else { model?.Entry.Capabilities?.Supports?.Vision })
        } else { nil }
        return PromptCapture(JsonElement.Parse(buffer.WrittenSpan,
            JsonDocumentOptions{MaxDepth: PreparedPromptCache.MaxDocumentDepth}), effective, buildTools, userModel,
            ModelReplayEnvironment(session.WorkingDirectory.Cwd ?? "", session.LocalContext?.StatePath ?? "",
                ShellToolName: BuiltinToolPlan.ShellName(windows), WindowsPathFlavor: windows,
                Session: session.Model.Replay), toolSnapshot, sessionMode, session.Tools.LastExternalUpdate)
    }

    shared {
        internal func EnvironmentInputs(windows bool, readKnob Func[string, string?]) JsonObject {
            let homeKey = if windows { "USERPROFILE" } else { "HOME" }
            let result = JsonObject()
            result["PATH"] = JsonValue.Create(readKnob("PATH"))
            result[homeKey] = JsonValue.Create(readKnob(homeKey))
            result["GH_HOST"] = JsonValue.Create(readKnob("GH_HOST"))
            return result
        }

        private func Digest(value JsonElement) string? ->
            if value.ValueKind == JsonValueKind.Undefined { nil } else { PreparedPromptCache.Fingerprint(value) }

        private func AppendText(value JsonElement) string? {
            if value.ValueKind == JsonValueKind.String { return value.GetString() }
            if value.ValueKind != JsonValueKind.Array { return nil }
            let blocks = List[string]()
            for block in value.EnumerateArray() {
                let text = Member(block, "content")
                if text.ValueKind == JsonValueKind.String { blocks.Add(text.GetString()!!) }
            }
            return string.Join("\n\n", blocks)
        }

        private func CopyOption(options JsonElement, name string) JsonElement {
            let value = Member(options, name)
            return if value.ValueKind == JsonValueKind.Undefined { value } else { value.Clone() }
        }

        private func Member(value JsonElement, name string) JsonElement ->
            if value.ValueKind == JsonValueKind.Object && value.TryGetProperty(name, out let member) { member }
            else { default(JsonElement) }

        private func Node(value JsonElement) JsonNode? ->
            if value.ValueKind == JsonValueKind.Undefined { nil } else {
                JsonNode.Parse(value.GetRawText(), documentOptions: JsonDocumentOptions{MaxDepth: Limits.MaxJsonNestingDepth})
            }

        private func Strings(values IEnumerable[string]) JsonArray {
            let result = JsonArray()
            for value in values { result.Insert(result.Count, JsonValue.Create(value)) }
            return result
        }

        private func Model(value ModelIdentity?) JsonObject? {
            if value == nil { return nil }
            let result = JsonObject()
            result["selectionId"] = JsonValue.Create(value.SelectionId)
            result["catalogSelectionId"] = JsonValue.Create(value.CatalogSelectionId)
            result["behaviorId"] = JsonValue.Create(value.BehaviorId)
            result["wireModel"] = JsonValue.Create(value.WireModel)
            result["providerId"] = JsonValue.Create(value.Provider?.Id)
            result["providerKind"] = JsonValue.Create(value.Provider?.Kind.ToString())
            return result
        }
    }
}
