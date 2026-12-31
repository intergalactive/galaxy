package Galaxy.Runtime.Core

import Galaxy.Base.Configuration
import Galaxy.Base.Protocol
import Galaxy.Contracts
import Galaxy.Runtime.Core.Events
import Galaxy.Runtime.Core.Providers
import System
import System.Buffers
import System.Collections.Generic
import System.Collections.Immutable
import System.IO
import System.Linq
import System.Text.Json
import System.Text.Json.Nodes
import System.Threading
import System.Threading.Tasks

internal enum InitialPermissionMode { Manual, Assisted, AllowAll }

internal data class SessionCreateFeatures(Ambient JsonElement, Callbacks ImmutableHashSet[string], Capabilities ImmutableArray[string])

internal sealed class SessionCreatePlan(
    internalId string, options JsonElement, cwd string?, trust bool, tools SessionToolPolicy,
    readToolInputs Func[SessionToolInputs], external ExternalToolDefinitions,
    permission InitialPermissionMode, runtimeInstance Guid, emitStart bool,
    dispatch RequestDispatch?, shellOptions ShellOptions, inheritedShells ShellManager?,
    largeOutput LargeOutputConfig, subagent bool = false) {
    internal let Id string = internalId
    internal let Options JsonElement = options
    internal let LargeOutput LargeOutputConfig = largeOutput
    internal let Cwd string? = cwd
    internal let Trust bool = trust
    internal let Tools SessionToolPolicy = tools
    internal let EmitStart bool = emitStart
    internal let Dispatch RequestDispatch? = dispatch
    internal let Streaming bool = EventEmissionFields.BooleanOption(options, "streaming", false)
    internal let Model string? = if options.TryGetProperty("provider", out _) {
        SessionCreate.Text(options, "model")
    } else { SessionCreate.OptionText(options, "model") }
    internal let Effort string? = SessionCreate.OptionText(options, "reasoningEffort")
    internal let Summary string? = SessionCreate.OptionalEnum(options, "reasoningSummary", []string{"none", "concise", "detailed"}, "reasoning summary")
    internal let Verbosity string? = SessionCreate.OptionalEnum(options, "verbosity", []string{"low", "medium", "high"})
    internal let Tier JsonElement = SessionCreate.ContextTier(options)
    internal let EnableDiscovery bool = SessionCreate.Flag(options, "enableConfigDiscovery")
    // Subagents never track, even when their options carry the flag.
    internal let TrackFileChanges bool = SessionCreate.Flag(options, "enableFileChangeTracking") && !subagent
    internal let SkipInstructions bool = SessionCreate.Flag(options, "skipCustomInstructions", true)
    internal let SkipEmbeddings bool = SessionCreate.Flag(options, "skipEmbeddingRetrieval", true)
    internal let InfiniteSessions bool = SessionCreate.InfiniteSessions(options)
    internal let Mode SessionMode = SessionCreate.ReadMode(options)
    internal let RetryCodes ImmutableArray[RetryStatusRange]? = TurnLoopConfig.ReadRetryCodes(options)
    internal let IsExperimentalMode bool? = if options.TryGetProperty("isExperimentalMode", out _) {
        SessionCreate.Flag(options, "isExperimentalMode")
    } else { nil }
    internal let FeatureOverrides IReadOnlyDictionary[string, bool]? = FeatureFlagResolver.ReadOverrides(options, "featureFlags")
    private let features SessionCreateFeatures = SessionCreate.ReadFeatures(options)
    internal prop CallbackFlags ImmutableHashSet[string] -> features.Callbacks
    internal let SubagentDepth int32 = 0
    internal prop Descriptor JsonElement { get; private set; }

    internal func Apply(session SessionScope, owner ConnectionScope?) {
        if session.NativeId != Id { throw InvalidOperationException("The native session ID differs from the requested ID.") }
        let route = session.Route!!
        route.Services.ConfigureShells(shellOptions, inheritedShells)
        route.Services.SetShellNotifications(features.Capabilities.Contains("system-notifications"))
        route.Mode.Current = Mode
        route.Permissions.Initial = permission
        route.WorkingDirectory.Trusted = Trust
        route.AgentTree.Depth = SubagentDepth
        route.Settings.SkipCustomInstructions = SkipInstructions
        route.Settings.SkipEmbeddingRetrieval = SkipEmbeddings
        route.Settings.InfiniteSessions = InfiniteSessions
        route.Settings.LiveOptions = SessionOptionsPatch.Read(Options).Plan(SessionOptionsPatch.Empty).Values
        if SubagentDepth != 0 { route.Settings.ToolCeiling = Tools }
        let model = session.ModelSelection.Identity
        let providers = route.Model.Providers
        let bound = if model?.Provider == nil && model != nil { providers.ResolveModel(model.SelectionId)?.Identity }
                    else { model }
        let baseInputs = readToolInputs()
        let facts = baseInputs.ResolveFacts(route, bound, OperatingSystem.IsWindows())
        let root = route.AgentTree.Depth == 0
        if !external.Tools.IsEmpty {
            let (offered, _) = baseInputs.Build(facts, Tools, root, diagnostics: false)
            ExternalToolDefinitions.ValidateClashes(external.Tools, offered.Tools)
        }
        lock session.Engine.SessionGate {
            let basis = SessionToolConfiguration(Tools, baseInputs)
            let registrations = if owner != nil && owner.CanSetExternalToolsLocked(session) {
                route.Tools.PlanExternalLocked(basis, owner, external.Tools)
            } else { ImmutableArray[ExternalToolRegistration].Empty }
            let combined = basis.WithRegistrations(registrations)
            let (surface, builtins) = combined.Inputs!!.Build(facts, Tools, root)
            route.Tools.Configuration = combined with {
                Surface = surface with { Diagnostics = surface.Diagnostics.AddRange(external.Warnings) },
                Builtins = builtins
            }
            owner?.TrackDirectExternalToolsLocked(session, !registrations.IsEmpty)
        }
        let selected = route.Model.SelectedModel
        let providerId = session.ModelSelection.Identity?.Provider?.Id
        route.Model.InitialSelection = EventModelSelection(selected, providerId, nil, nil, nil, nil,
            Effort, Summary, Verbosity, Tier)
        Descriptor = Describe(route, features.Ambient, features.Capabilities, CallbackFlags.Contains("requestElicitation"))
        if !route.TryReplaceMetadata(SessionRouteMetadata(Descriptor: Descriptor)) {
            throw InvalidOperationException("Session state is busy.")
        }
        // Interim: without a local session directory there is nowhere private to stage backups.
        if TrackFileChanges && root && route.Settings.SessionDirectory != nil {
            route.Rewind.Enable(route.Conversation, route.Settings.SessionDirectory.StatePath, session.Engine.Clock)
        }
    }

    internal func ConfigureStart(start SessionStartEventBuilder) {
        let _ = start.WithRuntimeInstanceId(runtimeInstance.ToString("D"))
        if Cwd != nil { let _ = start.WithContext(SessionDirectoryContext(Cwd).ToWire()) }
    }

    shared {
        // The descriptor nests client JSON (ambient features, context tier) a few levels below its root.
        internal let DescriptorDocument JsonDocumentOptions = JsonDocumentOptions{MaxDepth: Limits.MaxJsonNestingDepth + 4}

        internal func Describe(route LiveSession, ambient JsonElement = default(JsonElement),
                               capabilities ImmutableArray[string] = default(ImmutableArray[string]),
                               elicitation bool = false) JsonElement ->
            DescribeConfiguration(route, ambient, capabilities, elicitation, route.Tools.Configuration, route.Model.InitialSelection,
                route.Scope.ModelSelection.Identity, route.Scope.TurnLoop)

        internal func DescribeConfiguration(route LiveSession, ambient JsonElement, capabilities ImmutableArray[string],
                                            elicitation bool, tools SessionToolConfiguration, selection EventModelSelection?,
                                            identity ModelIdentity?, loop TurnLoopConfig) JsonElement {
            let config = JsonObject()
            config["availableTools"] = Names(tools.Policy.Available)
            config["excludedTools"] = Names(tools.Policy.Excluded)
            config["activeTools"] = ActiveToolNames(tools)
            config["sessionCapabilities"] = if capabilities.IsDefault { JsonArray() } else { Names(capabilities) }
            config["ambientFeatures"] = JsonNode.Parse((if ambient.ValueKind == JsonValueKind.Undefined {
                SessionCreate.ReadAmbientFeatures(default(JsonElement))
            } else { ambient }).GetRawText(), nil, DescriptorDocument)
            if route.Scope.Engine.Fetch.Admission.Offline {
                let offline = JsonObject()
                let removed = JsonArray()
                let removedNodes IList[JsonNode?] = removed
                for name in tools.Builtins?.OfflineRemoved ?? ImmutableArray[string].Empty {
                    if tools.Policy.AllowsOfflineBuiltin(name) { removedNodes.Add(JsonValue.Create(name)) }
                }
                offline["removedTools"] = removed
                offline["unreachableProviders"] = Names(route.Model.Providers.UnreachableProviders())
                offline["unreachableMcpServers"] = JsonArray()
                config["offline"] = offline
            }
            if let seed = loop.SamplingSeed { config["samplingSeed"] = JsonValue.Create(seed) }
            if let sampling = EffectiveSampling(route, identity, selection?.ReasoningEffort, loop) {
                config["effectiveSampling"] = sampling
            }
            let descriptor = JsonObject()
            descriptor["sessionId"] = JsonValue.Create(route.Key.Id)
            descriptor["sessionConfiguration"] = config
            if let local = route.LocalContext {
                descriptor["sessionDirectory"] = JsonValue.Create(local.StatePath)
            }
            if elicitation {
                let ui = JsonObject()
                ui["elicitation"] = JsonValue.Create(true)
                let accepted = JsonObject()
                accepted["ui"] = ui
                descriptor["capabilities"] = accepted
            }
            let model = if selection == nil { route.Model.SelectedModel } else { selection.Model }
            if let selected = model {
                let state = JsonObject()
                state["modelId"] = JsonValue.Create(selected)
                if let provider = selection?.ProviderId { state["providerId"] = JsonValue.Create(provider) }
                if let effort = selection?.ReasoningEffort { state["reasoningEffort"] = JsonValue.Create(effort) }
                if let tier = selection?.ContextTier {
                    if tier.ValueKind != JsonValueKind.Undefined { state["contextTier"] = JsonNode.Parse(tier.GetRawText(), nil, DescriptorDocument) }
                }
                descriptor["modelState"] = state
            }
            return JsonElement.Parse(descriptor.ToJsonString(), DescriptorDocument)
        }

        // Builds the root model's next request body without sending it, then reads its sampling members.
        private func EffectiveSampling(route LiveSession, identity ModelIdentity?, effort string?,
                                       loop TurnLoopConfig) JsonObject? {
            if identity == nil { return nil }
            let providers = route.Model.Providers
            try {
                guard let bound = providers.BindRunModel(identity, loop.Model) else { return nil }
                if bound.Provider == nil { return nil }
                using let turn = route.Scope.Engine.Fetch.CreateProviderTurn(providers, bound, SessionRunDriver.Converter)
                let reasoning = if let parsed = ReasoningPolicy.ParseEffort(effort) { ProviderReasoningOptions(parsed) } else { nil }
                return turn.EffectiveSampling(reasoning, loop)
            } catch (ProviderHttpConfigurationException) {
                return nil
            } catch (ModelReplayFailure) {
                return nil
            }
        }

        internal func RefreshToolDescriptor(descriptor JsonElement, tools SessionToolConfiguration) JsonElement {
            if descriptor.ValueKind == JsonValueKind.Undefined { return descriptor }
            let copy = JsonNode.Parse(descriptor.GetRawText())!!.AsObject()
            copy["sessionConfiguration"]!!.AsObject()["activeTools"] = ActiveToolNames(tools)
            return JsonElement.Parse(copy.ToJsonString())
        }

        private func ActiveToolNames(tools SessionToolConfiguration) JsonArray {
            let active = ImmutableArray.CreateBuilder[string]()
            if let surface = tools.Surface {
                for tool in surface.Tools { active.Add(tool.Name) }
            }
            return Names(active.ToImmutable())
        }

        private func Names(values ImmutableArray[string]) JsonArray {
            let result = JsonArray()
            let nodes IList[JsonNode?] = result
            for name in values { nodes.Add(JsonValue.Create(name)) }
            return result
        }
    }
}

internal shared class SessionCreate {
    internal const Method string = "session.create"
    private let permissionModes []string = []string{"manual", "assisted", "allow-all"}
    private let modes []string = []string{"interactive", "plan", "autopilot"}
    private let storageModes []string = []string{"in-memory", "persistent"}
    private let ambientOptIns []string = []string{
        "enableConfigDiscovery", "enableInstalledPlugins", "enableOnDemandInstructionDiscovery", "enableEnvironmentContext",
        "enableSkills", "enableFileHooks", "enableSessionStore", "enableHostGitOperations", "enableOnDeviceMcpRegistry"
    }
    private let callbackOptIns []string = []string{
        "requestPermission", "requestUserInput", "requestElicitation", "requestExitPlanMode",
        "requestShellAuthentication", "requestCanvasRenderer"
    }
    private let builtInAgents HashSet[string] = HashSet[string](StringComparer.Ordinal) {
        "explore", "task", "general-purpose", "rubber-duck", "code-review", "research", "security-review",
        "rem-agent", "execution-subagent", "search-subagent", "autopilot-completion-review"
    }

    internal func Register(registry NativeHandlerRegistry) {
        registry.RegisterEngineHandled("server", Method)
    }

    // Future entry points pass their normalized options here; a runtime child also supplies its creator.
    internal func CreateAsync(connection ConnectionScope, input JsonElement, token CancellationToken,
                              creator SessionScope? = nil, emitStart bool = true,
                              rawOptions ReadOnlyMemory[uint8] = default(ReadOnlyMemory[uint8])) Task[JsonElement] {
        let engine = connection.Engine
        let options = if input.ValueKind == JsonValueKind.Undefined { JsonElement.Parse("{}") } else { input }
        if options.ValueKind != JsonValueKind.Object { throw Invalid("Session options must be an object.") }
        let largeOutput = LargeOutputConfig.PrepareOption(options, rawOptions) ?? LargeOutputConfig.Unset
        let permission = ReadPermission(options)
        if creator != nil && creator.Engine != engine {
            throw Invalid("The creating session belongs to another runtime.")
        }
        let host = engine.Process.SessionHost
        host.ValidateCreateHandoff(connection, options)
        let (cwd, trust) = ReadWorkingDirectory(options)
        let id = SessionId.ForCreate(options)
        ValidateAgents(options, "excludedBuiltinAgents")
        ValidateAgents(options, "includedBuiltinAgents")
        let external = ExternalToolDefinitions.Read(options)
        let inherited = creator?.Route?.Tools.Policy
        let available = Names(options, "availableTools", required: inherited == nil)
        let excluded = Names(options, "excludedTools")
        let policy = if inherited == nil { SessionToolPolicy(available, excluded) } else {
            inherited.Narrow(available, excluded)
        }
        ValidateOptions(options)
        let shellOptions = ShellOptions.Read(options, ShellOptions.PlatformShell)
        let dispatch = if creator == nil { RuntimeContext.Dispatch.Current } else { nil }
        let readInputs = PlanToolInputs(engine, id, options, policy, external.Wire)
        let settings = SessionCreatePlan(id, options, cwd ?? Directory.GetCurrentDirectory(), trust, policy, readInputs, external, permission,
            engine.RuntimeInstanceId, emitStart, dispatch, shellOptions, creator?.Route?.Services.Shells, largeOutput, creator != nil)
        let key = dispatch?.RequestKey ?? Guid.NewGuid().ToString("D")
        let requestKey = "${connection.ConnectionId}:$key"
        return ConstructAndReportAsync(connection, creator, trust, policy, settings, requestKey, token)
    }

    private async func ConstructAndReportAsync(connection ConnectionScope, creator SessionScope?, trust bool,
        policy SessionToolPolicy, settings SessionCreatePlan, requestKey string, token CancellationToken) Task[JsonElement] {
        let engine = connection.Engine
        var created SessionScope? = nil
        let pending = engine.Routes.Lifecycle.RunConstructionAsync(settings.Id, requestKey, operation -> {
            if creator != nil {
                lock engine.SessionGate { engine.RequireSessionLocked(creator) }
            }
            if let descriptor = engine.AdoptCreatedSession(settings.Id, connection, trust, token,
                if creator == nil { nil } else { policy }, settings) { return descriptor }
            created = engine.Process.SessionHost.CreateSession(connection, settings, operation, token)
            return settings.Descriptor
        }, token)
        let descriptor = await pending.ConfigureAwait(false)
        if let route = created?.Route {
            try {
                let report = route.Tools.ReportConfigurationAsync(route)
                await report.ConfigureAwait(false)
            } catch (ObjectDisposedException) {
                // Closing concurrently with create must not turn a published session into a failed create.
            }
        }
        return descriptor
    }

    internal func ReadPermission(options JsonElement) InitialPermissionMode ->
        InitialPermissionMode(EnumIndex(options, "permissionMode", permissionModes))

    internal func PermissionName(mode InitialPermissionMode) string -> permissionModes[int32(mode)]

    internal func ReadWorkingDirectory(options JsonElement) (string?, bool) {
        let trust = Flag(options, "trustWorkingDirectory")
        let cwd = ReadDirectoryPath(options, "workingDirectory")
        if trust && cwd == nil {
            throw Invalid("workingDirectory must be an absolute path for this session.")
        }
        return (cwd, trust)
    }

    internal func ReadDirectoryPath(options JsonElement, field string) string? {
        guard let path = OptionText(options, field) else { return nil }
        if !Path.IsPathFullyQualified(path) || path.IndexOf('\0') >= 0 {
            throw Invalid("$field must be an absolute path for this session.")
        }
        return Path.TrimEndingDirectorySeparator(path)
    }

    internal func PlanToolInputs(engine EngineScope, id string, options JsonElement, policy SessionToolPolicy,
                                 external JsonElement, live SessionToolInputs? = nil) Func[SessionToolInputs] {
        let requested = if options.TryGetProperty("requestedTools", out _) { Names(options, "requestedTools") }
                        else { live?.Requested ?? default(ImmutableArray[string]) }
        let agent = if live != nil && !options.TryGetProperty("defaultAgent", out _) {
            live.Agent
        } else { ReadToolSelection(options) }
        let seam = engine.Process.FeatureHooks.ToolHandlers.Lookup()
        var discoverMcp Func[JsonElement, ImmutableArray[SessionTool]]? = nil
        if !seam.IsCompiledOut {
            let provider = seam.Provider
            let entries = policy.AllowLists.SelectMany(list -> list).Distinct(StringComparer.Ordinal).ToArray()
            provider.ValidateSessionTools(entries, policy.Excluded, external)
            discoverMcp = definitions -> SessionToolComposition.Mcp(provider.BuildSessionToolSurface(
                id, []string{"mcp:*"}, Array.Empty[string](), definitions))
        }
        return () -> {
            return SessionToolInputs(requested, ImmutableArray[SessionTool].Empty, agent,
                discoverMcp?.Invoke(external) ?? ImmutableArray[SessionTool].Empty,
                live?.BuiltinInstructions, externalDefinitions: external, discoverMcp: discoverMcp)
        }
    }

    internal func ValidateOptions(options JsonElement) {
        SessionOptionsRpc.ValidateStoredOptions(options)
        let _ = OptionText(options, "clientName")
        let _ = Flag(options, "streaming")
        let _ = Flag(options, "includeSubAgentStreamingEvents", true)
        let _ = EnumIndex(options, "envValueMode", []string{"direct"})
        if options.TryGetProperty("systemMessage", out let message) {
            if message.ValueKind != JsonValueKind.Object { throw Invalid("systemMessage must be an object.") }
            let mode = EnumIndex(message, "mode", []string{"append", "replace"}, "systemMessage.mode")
            if message.TryGetProperty("content", out let content) {
                if content.ValueKind is not (JsonValueKind.String or JsonValueKind.Array) {
                    throw Invalid("systemMessage.content must be a string or an array.")
                }
            } else if mode == 1 {
                throw Invalid("systemMessage.content is required in replace mode.")
            }
            // The system message becomes prompt text, so it must decode; tools stay opaque.
            if !Decodes(message) { throw Invalid("systemMessage must contain only valid strings.") }
        }
    }

    private func Decodes(value JsonElement) bool {
        try {
            switch value.ValueKind {
                case JsonValueKind.Object {
                    for field in value.EnumerateObject() {
                        let _ = field.Name
                        if !Decodes(field.Value) { return false }
                    }
                }
                case JsonValueKind.Array {
                    for item in value.EnumerateArray() { if !Decodes(item) { return false } }
                }
                case JsonValueKind.String { let _ = value.GetString() }
                default {}
            }
            return true
        } catch (InvalidOperationException) {
            return false
        }
    }

    internal func ReadAmbientFeatures(options JsonElement) JsonElement {
        let ambient = JsonObject()
        for field in ambientOptIns { ambient[field] = JsonValue.Create(Flag(options, field)) }
        ambient["skipCustomInstructions"] = JsonValue.Create(Flag(options, "skipCustomInstructions", true))
        ambient["skipEmbeddingRetrieval"] = JsonValue.Create(Flag(options, "skipEmbeddingRetrieval", true))
        for field in []string{"embeddingCacheStorage", "mcpOAuthTokenStorage"} {
            ambient[field] = JsonValue.Create(storageModes[EnumIndex(options, field, storageModes)])
        }
        let memory = JsonObject()
        if options.ValueKind == JsonValueKind.Object && options.TryGetProperty("memory", out let value) {
            if value.ValueKind != JsonValueKind.Object { throw Invalid("memory must be an object.") }
            memory["enabled"] = JsonValue.Create(Flag(value, "enabled", label: "memory.enabled"))
        } else { memory["enabled"] = JsonValue.Create(false) }
        ambient["memory"] = memory
        return JsonElement.Parse(ambient.ToJsonString())
    }

    internal func ReadFeatures(options JsonElement) SessionCreateFeatures {
        let ambient = ReadAmbientFeatures(options)
        let enabled = ImmutableHashSet.CreateBuilder[string](StringComparer.Ordinal)
        for field in callbackOptIns { if Flag(options, field) { let _ = enabled.Add(field) } }
        let callbacks = enabled.ToImmutable()
        return SessionCreateFeatures(ambient, callbacks, ReadCapabilities(options, ambient, callbacks))
    }

    internal func MergePromptOptions(previous JsonElement, updates JsonElement) JsonElement {
        let buffer = ArrayBufferWriter[uint8]()
        using let writer = Utf8JsonWriter(buffer, JsonWriterOptions{MaxDepth: Limits.MaxJsonNestingDepth})
        writer.WriteStartObject()
        WritePromptOptions(writer, previous, updates, ambientOptIns)
        WritePromptOptions(writer, previous, updates, callbackOptIns)
        let rest = []string{"systemMessage", "requestedTools", "tools", "sessionCapabilities", "skipCustomInstructions",
            "skipEmbeddingRetrieval", "embeddingCacheStorage", "mcpOAuthTokenStorage", "memory"}
        WritePromptOptions(writer, previous, updates, rest)
        writer.WriteEndObject()
        writer.Flush()
        return JsonElement.Parse(buffer.WrittenSpan, JsonDocumentOptions{MaxDepth: Limits.MaxJsonNestingDepth})
    }

    private func WritePromptOptions(writer Utf8JsonWriter, previous JsonElement, updates JsonElement, names []string) {
        for name in names {
            if (updates.ValueKind == JsonValueKind.Object && updates.TryGetProperty(name, out var member)) ||
                (previous.ValueKind == JsonValueKind.Object && previous.TryGetProperty(name, out member)) {
                writer.WritePropertyName(name)
                // Tool definitions are opaque client JSON; the other options are validated and decoded.
                if name == "tools" {
                    writer.WriteRawValue(member.GetRawText(), skipInputValidation: true)
                } else {
                    member.WriteTo(writer)
                }
            }
        }
    }

    private func ReadCapabilities(options JsonElement, ambient JsonElement, callbacks ImmutableHashSet[string]) ImmutableArray[string] {
        let elicitation = callbacks.Contains("requestElicitation")
        if options.TryGetProperty("sessionCapabilities", out _) { return Names(options, "sessionCapabilities") }
        let result = ImmutableArray.CreateBuilder[string]()
        if callbacks.Contains("requestUserInput") || elicitation { result.Add("ask-user") }
        if elicitation { result.Add("elicitation") }
        if callbacks.Contains("requestExitPlanMode") { result.Add("plan-mode") }
        if callbacks.Contains("requestShellAuthentication") { result.Add("shell-authentication") }
        if callbacks.Contains("requestCanvasRenderer") { result.Add("canvas-renderer") }
        if ambient.GetProperty("enableSessionStore").GetBoolean() { result.Add("session-store") }
        if ambient.GetProperty("memory").GetProperty("enabled").GetBoolean() { result.Add("memory") }
        return result.ToImmutable()
    }

    private func ReadToolSelection(options JsonElement) SessionToolSelection {
        if !options.TryGetProperty("defaultAgent", out let agent) { return SessionToolSelection.Default }
        if agent.ValueKind != JsonValueKind.Object { throw Invalid("defaultAgent must be an object.") }
        return SessionToolSelection(default(ImmutableArray[string]), Names(agent, "excludedTools"), ImmutableArray[string].Empty)
    }

    internal func Construct(connection ConnectionScope, settings SessionCreatePlan, operation SessionConstructionOperation,
                            token CancellationToken) SessionScope {
        let engine = connection.Engine
        let local = if settings.InfiniteSessions { engine.SessionStateFiles?.Context(settings.Id) } else { nil }
        return engine.OpenSession(token, isExperimentalMode: settings.IsExperimentalMode, overrides: settings.FeatureOverrides,
            owner: connection, publicId: settings.Id, localContext: local, cwd: settings.Cwd,
            enableConfigDiscovery: settings.EnableDiscovery, trusted: settings.Trust, sessionOptions: settings.Options,
            suppressStart: !settings.EmitStart, operation: operation, construction: settings, dispatch: settings.Dispatch)
    }

    internal func ValidateAgents(options JsonElement, field string) {
        let agents = Names(options, field)
        for name in agents {
            if !builtInAgents.Contains(name) { throw Invalid("Unknown built-in agent '$name' in $field.") }
        }
    }

    internal func Names(options JsonElement, field string, required bool = false) ImmutableArray[string] {
        if !options.TryGetProperty(field, out let value) {
            if required { throw Invalid("Missing required field '$field'.") }
            return if field == "availableTools" { default(ImmutableArray[string]) } else { ImmutableArray[string].Empty }
        }
        if value.ValueKind != JsonValueKind.Array { throw Invalid("$field must be an array of strings.") }
        let result = ImmutableArray.CreateBuilder[string]()
        for entry in value.EnumerateArray() {
            if entry.ValueKind != JsonValueKind.String { throw Invalid("$field must be an array of strings.") }
            result.Add(SessionId.ReadString(entry))
        }
        return result.ToImmutable()
    }

    internal func ReadMode(options JsonElement) SessionMode -> SessionMode(EnumIndex(options, "mode", modes))

    internal func OptionalEnum(options JsonElement, field string, values []string, label string? = nil) string? ->
        if options.TryGetProperty(field, out _) { values[EnumIndex(options, field, values, label)] } else { nil }

    internal func ContextTier(options JsonElement) JsonElement {
        if !options.TryGetProperty("contextTier", out let value) { return default(JsonElement) }
        let _ = EnumIndex(options, "contextTier", []string{"default", "long_context"}, "context tier")
        return value.Clone()
    }

    private func EnumIndex(options JsonElement, field string, values []string, label string? = nil) int32 {
        if options.ValueKind != JsonValueKind.Object || !options.TryGetProperty(field, out let value) { return 0 }
        let index = if value.ValueKind == JsonValueKind.String { Array.IndexOf(values, SessionId.ReadString(value)) } else { -1 }
        if index < 0 { throw StructuredRequestException(RequestErrorFinalization.InvalidEnumValue(label ?? field, value, values)) }
        return index
    }

    internal func InfiniteSessions(options JsonElement) bool {
        if !options.TryGetProperty("infiniteSessions", out let value) { return true }
        if value.ValueKind == JsonValueKind.Object { return Flag(value, "enabled", true) }
        return Flag(options, "infiniteSessions")
    }

    internal func Text(options JsonElement, field string) string? {
        if !options.TryGetProperty(field, out let value) || value.ValueKind == JsonValueKind.Null { return nil }
        if value.ValueKind == JsonValueKind.String {
            try { return value.GetString() }
            catch (InvalidOperationException) {}
        }
        throw Invalid("$field must be a valid string.")
    }

    internal func OptionText(options JsonElement, field string) string? {
        if options.TryGetProperty(field, out let value) && value.ValueKind == JsonValueKind.Null {
            throw Invalid("$field must be a valid string.")
        }
        return Text(options, field)
    }

    internal func Flag(options JsonElement, field string, fallback bool = false, label string? = nil) bool {
        if options.ValueKind != JsonValueKind.Object || !options.TryGetProperty(field, out let value) { return fallback }
        if value.ValueKind is JsonValueKind.True or JsonValueKind.False { return value.GetBoolean() }
        throw Invalid("${label ?? field} must be a boolean.")
    }

    internal func Invalid(message string) StructuredRequestException ->
        StructuredRequestException(RequestErrorEnvelope(RequestErrorCode.InvalidParams, message, nil))
}
