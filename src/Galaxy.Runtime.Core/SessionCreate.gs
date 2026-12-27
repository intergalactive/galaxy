package Galaxy.Runtime.Core

import Galaxy.Base.Configuration
import Galaxy.Base.Tools
import Galaxy.Contracts
import Galaxy.Runtime.Core.Events
import Galaxy.Runtime.Core.Providers
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.IO
import System.Text.Json
import System.Text.Json.Nodes
import System.Threading
import System.Threading.Tasks

internal enum InitialPermissionMode { Manual, Assisted, AllowAll }

internal data class SessionCreateFeatures(Ambient JsonElement, Callbacks ImmutableHashSet[string], Capabilities ImmutableArray[string])

internal data class SessionToolPolicy(Available ImmutableArray[string], Excluded ImmutableArray[string]) {
    shared {
        internal let Empty SessionToolPolicy = SessionToolPolicy(ImmutableArray[string].Empty, ImmutableArray[string].Empty)
    }

    internal func Narrow(available ImmutableArray[string], excluded ImmutableArray[string]) SessionToolPolicy {
        let allowed = HashSet[string](available, StringComparer.Ordinal)
        let retained = ImmutableArray.CreateBuilder[string]()
        for name in Available {
            if allowed.Contains(name) { retained.Add(name) }
        }
        let denied = HashSet[string](Excluded, StringComparer.Ordinal)
        let exclusions = Excluded.ToBuilder()
        for name in excluded {
            if denied.Add(name) { exclusions.Add(name) }
        }
        return SessionToolPolicy(retained.ToImmutable(), exclusions.ToImmutable())
    }

    internal func IsWithin(ceiling SessionToolPolicy) bool ->
        HashSet[string](ceiling.Available, StringComparer.Ordinal).IsSupersetOf(Available) &&
        HashSet[string](Excluded, StringComparer.Ordinal).IsSupersetOf(ceiling.Excluded)

    internal func AllowsOfflineBuiltin(name string) bool {
        let qualified = "builtin:" + name
        return MatchesBuiltin(Available, name, qualified) && !MatchesBuiltin(Excluded, name, qualified)
    }

    private func MatchesBuiltin(selectors ImmutableArray[string], name string, qualified string) bool ->
        selectors.Contains(name) || selectors.Contains(qualified) || selectors.Contains("builtin:*")
}

internal sealed class SessionCreatePlan(
    internalId string, options JsonElement, cwd string?, trust bool, tools SessionToolPolicy,
    external JsonElement, requestedTools ImmutableArray[string], permission InitialPermissionMode, runtimeInstance Guid, emitStart bool,
    toolHandlers IToolHandlers?, dispatch RequestDispatch?) {
    internal let Id string = internalId
    internal let Options JsonElement = options
    internal let Cwd string? = cwd
    internal let Trust bool = trust
    internal let Tools SessionToolPolicy = tools
    internal let ExternalTools JsonElement = external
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

    internal func Apply(session SessionScope) {
        if session.NativeId != Id { throw InvalidOperationException("The native session ID differs from the requested ID.") }
        let route = session.Route!!
        route.Mode.Current = Mode
        route.Permissions.Initial = permission
        route.WorkingDirectory.Trusted = Trust
        route.AgentTree.Depth = SubagentDepth
        route.Settings.SkipCustomInstructions = SkipInstructions
        route.Settings.SkipEmbeddingRetrieval = SkipEmbeddings
        route.Settings.InfiniteSessions = InfiniteSessions
        route.Tools.Policy = Tools
        let model = session.ModelSelection.Identity
        let providers = route.Model.Providers
        let bound = if model?.Provider == nil && model != nil { providers.ResolveModel(model.SelectionId)?.Identity }
                    else { model }
        let policies = ModelPolicyCatalog.BuiltIn
        let policy = if bound != nil && bound.Provider != nil {
            let provider = providers.Resolve(bound.Provider)
            provider.Configuration.ResolvePolicy(bound.BehaviorId, nil, provider.FindRow(bound)).Policy
        } else { policies.ResolveProfile("default") }
        let variant = policies.ToolVariantFor(policy)
        let builtins = BuiltinToolPlan.Assemble(BuiltinToolFacts(OperatingSystem.IsWindows(),
            session.Engine.Fetch.Admission.Offline, variant.EditingToolsStyle, variant.GrepToolName,
            policy.Supports.TryGetValue("customTools", out let custom) && custom.ValueKind == JsonValueKind.True,
            requestedTools))
        route.Tools.Builtins = SessionBuiltinTools(BuiltinToolPlan.Serialize(builtins.Tools), builtins.OfflineRemoved)
        if let handlers = toolHandlers {
            route.Tools.Active = ImmutableArray.CreateRange(
                handlers.BuildSessionToolSurface(Id, Tools.Available, Tools.Excluded, ExternalTools))
        }
        let selected = route.Model.SelectedModel
        let providerId = session.ModelSelection.Identity?.Provider?.Id
        route.Model.InitialSelection = EventModelSelection(selected, providerId, nil, nil, nil, nil,
            Effort, Summary, Verbosity, Tier)
        Descriptor = Describe(route, features.Ambient, features.Capabilities, CallbackFlags.Contains("requestElicitation"))
        if !route.TryReplaceMetadata(SessionRouteMetadata(Descriptor: Descriptor)) {
            throw InvalidOperationException("Session state is busy.")
        }
    }

    internal func ConfigureStart(start SessionStartEventBuilder) {
        let _ = start.WithRuntimeInstanceId(runtimeInstance.ToString("D"))
        if Cwd != nil { let _ = start.WithContext(WorkingDirectoryContextBuilder(Cwd)) }
    }

    shared {
        internal func Describe(route LiveSession, ambient JsonElement = default(JsonElement),
                               capabilities ImmutableArray[string] = default(ImmutableArray[string]),
                               elicitation bool = false) JsonElement {
            let config = JsonObject()
            config["availableTools"] = Names(route.Tools.Policy.Available)
            config["excludedTools"] = Names(route.Tools.Policy.Excluded)
            config["activeTools"] = Names(route.Tools.Active)
            config["sessionCapabilities"] = if capabilities.IsDefault { JsonArray() } else { Names(capabilities) }
            config["ambientFeatures"] = JsonNode.Parse((if ambient.ValueKind == JsonValueKind.Undefined {
                SessionCreate.ReadAmbientFeatures(default(JsonElement))
            } else { ambient }).GetRawText())
            if route.Scope.Engine.Fetch.Admission.Offline {
                let offline = JsonObject()
                let removed = JsonArray()
                let removedNodes IList[JsonNode?] = removed
                for name in route.Tools.Builtins?.OfflineRemoved ?? ImmutableArray[string].Empty {
                    if route.Tools.Policy.AllowsOfflineBuiltin(name) { removedNodes.Add(JsonValue.Create(name)) }
                }
                offline["removedTools"] = removed
                offline["unreachableProviders"] = Names(route.Model.Providers.UnreachableProviders())
                offline["unreachableMcpServers"] = JsonArray()
                config["offline"] = offline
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
            if let selected = route.Model.SelectedModel {
                let state = JsonObject()
                state["modelId"] = JsonValue.Create(selected)
                if let provider = route.Model.InitialSelection?.ProviderId { state["providerId"] = JsonValue.Create(provider) }
                if let effort = route.Model.InitialSelection?.ReasoningEffort { state["reasoningEffort"] = JsonValue.Create(effort) }
                if let tier = route.Model.InitialSelection?.ContextTier {
                    if tier.ValueKind != JsonValueKind.Undefined { state["contextTier"] = JsonNode.Parse(tier.GetRawText()) }
                }
                descriptor["modelState"] = state
            }
            return JsonElement.Parse(descriptor.ToJsonString())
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
                              creator SessionScope? = nil, emitStart bool = true) Task[JsonElement] {
        let engine = connection.Engine
        let options = if input.ValueKind == JsonValueKind.Undefined { JsonElement.Parse("{}") } else { input }
        if options.ValueKind != JsonValueKind.Object { throw Invalid("Session options must be an object.") }
        let permission = InitialPermissionMode(EnumIndex(options, "permissionMode", permissionModes))
        if creator != nil && creator.Engine != engine {
            throw Invalid("The creating session belongs to another runtime.")
        }
        let host = engine.Process.SessionHost
        host.ValidateCreateHandoff(connection, options)
        let trust = Flag(options, "trustWorkingDirectory")
        let cwd = OptionText(options, "workingDirectory")
        if (trust && String.IsNullOrEmpty(cwd)) ||
            (cwd != nil && (!Path.IsPathFullyQualified(cwd) || cwd.IndexOf('\0') >= 0)) {
            throw Invalid("workingDirectory must be an absolute path for this session.")
        }
        let id = SessionId.ForCreate(options)
        ValidateAgents(options, "excludedBuiltinAgents")
        ValidateAgents(options, "includedBuiltinAgents")
        let external = ExternalTools(options)
        let inherited = creator?.Route?.Tools.Policy
        let available = Names(options, "availableTools", required: inherited == nil)
        let excluded = Names(options, "excludedTools")
        let policy = if inherited == nil { SessionToolPolicy(available, excluded) } else {
            inherited.Narrow(if available.IsDefault { inherited.Available } else { available }, excluded)
        }
        let tools = ResolveTools(engine, policy, external)
        ValidateOptions(options)
        let dispatch = if creator == nil { RuntimeContext.Dispatch.Current } else { nil }
        let requested = if options.TryGetProperty("requestedTools", out _) { Names(options, "requestedTools") }
                        else { default(ImmutableArray[string]) }
        let settings = SessionCreatePlan(id, options, cwd, trust, policy, external, requested, permission, engine.RuntimeInstanceId, emitStart, tools,
            dispatch)
        let key = dispatch?.RequestKey ?? Guid.NewGuid().ToString("D")
        let requestKey = "${connection.ConnectionId}:$key"
        return engine.Routes.Lifecycle.RunConstructionAsync(id, requestKey, operation -> {
            if creator != nil {
                lock engine.SessionGate { engine.RequireSessionLocked(creator) }
            }
            if let descriptor = engine.AdoptCreatedSession(id, connection, trust, token,
                if creator == nil { nil } else { policy }, settings) { return descriptor }
            let _ = host.CreateSession(connection, settings, operation, token)
            return settings.Descriptor
        }, token)
    }

    private func ValidateOptions(options JsonElement) {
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

    private func ResolveTools(engine EngineScope, policy SessionToolPolicy, external JsonElement) IToolHandlers? {
        let seam = engine.Process.FeatureHooks.ToolHandlers.Lookup()
        if !seam.IsCompiledOut {
            seam.Provider.ValidateSessionTools(policy.Available, policy.Excluded, external)
            return seam.Provider
        }
        if !policy.Available.IsEmpty {
            throw Invalid("Unsupported value for 'availableTools': tool policy is not available in this build.")
        }
        if external.ValueKind == JsonValueKind.Array && external.GetArrayLength() != 0 {
            throw Invalid("Unsupported value for 'tools': external tools are not available in this build.")
        }
        return nil
    }

    internal func Construct(connection ConnectionScope, settings SessionCreatePlan, operation SessionConstructionOperation,
                            token CancellationToken) SessionScope {
        let engine = connection.Engine
        let stateRoot = if settings.InfiniteSessions { engine.SessionStateRoot } else { nil }
        let local = if let root = stateRoot {
            LocalSessionContext(Path.Combine(root, settings.Id), if OperatingSystem.IsWindows() {
                SessionPathStyle.Windows
            } else { SessionPathStyle.Posix })
        } else { nil }
        return engine.OpenSession(token, isExperimentalMode: settings.IsExperimentalMode, overrides: settings.FeatureOverrides,
            owner: connection, publicId: settings.Id, localContext: local, cwd: settings.Cwd,
            enableConfigDiscovery: settings.EnableDiscovery, trusted: settings.Trust, sessionOptions: settings.Options,
            suppressStart: !settings.EmitStart, operation: operation, construction: settings, dispatch: settings.Dispatch)
    }

    private func ValidateAgents(options JsonElement, field string) {
        let agents = Names(options, field)
        for name in agents {
            if !builtInAgents.Contains(name) { throw Invalid("Unknown built-in agent '$name' in $field.") }
        }
    }

    private func ExternalTools(options JsonElement) JsonElement {
        if !options.TryGetProperty("tools", out let external) { return default(JsonElement) }
        if external.ValueKind != JsonValueKind.Array { throw Invalid("tools must be an array.") }
        let names = HashSet[string](StringComparer.Ordinal)
        for tool in external.EnumerateArray() {
            if tool.ValueKind != JsonValueKind.Object { throw Invalid("tools entries must be objects.") }
            let name = Text(tool, "name")
            if name == nil || name.Length > 64 || !SessionId.IsValid(name) {
                throw Invalid("External tool name contains invalid characters or exceeds 64 characters.")
            }
            if name is "tool_search_tool" or "run_program" { throw Invalid("External tool name '$name' is reserved.") }
            if !names.Add(name) { throw InvalidOperationException("Duplicate external tool name '$name'.") }
        }
        return external
    }

    private func Names(options JsonElement, field string, required bool = false) ImmutableArray[string] {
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
