package Galaxy.Runtime.Core

import Galaxy.Base.Concurrency
import Galaxy.Contracts
import Galaxy.Runtime.Core.Events
import Galaxy.Runtime.Core.Providers
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Text.Json
import System.Text.Json.Nodes
import System.Threading
import System.Threading.Tasks

internal data class SessionAttachResult(Status string, Handle SessionAttachment? = nil)

internal shared class SessionResume {
    internal const Method string = "session.resume"

    internal func Register(registry NativeHandlerRegistry) {
        registry.RegisterEngineHandled("server", Method)
    }

    internal func ResumeAsync(connection ConnectionScope, options JsonElement, token CancellationToken) Task[JsonElement] {
        if options.ValueKind != JsonValueKind.Object { throw SessionCreate.Invalid("Session options must be an object.") }
        let id = SessionCreate.OptionText(options, "sessionId")
        if !SessionId.IsValid(id) { throw SessionCreate.Invalid("sessionId must be a valid session ID.") }
        let optionsPlan = WarmResumeOptions(options)
        let engine = connection.Engine
        let dispatch = RuntimeContext.Dispatch.Current
        return engine.Routes.Lifecycle.RunSessionAsync[JsonElement](id!!, true, false,
            _ -> ResumeLiveAsync(connection, id!!, optionsPlan, dispatch, token), token)
    }

    private async func ResumeLiveAsync(connection ConnectionScope, id string, plan WarmResumeOptions,
                                       dispatch RequestDispatch?, token CancellationToken) Task[JsonElement] {
        let engine = connection.Engine
        let host = engine.Process.SessionHost
        let session = engine.FindSession(id) ?? throw StructuredRequestException(SessionPreparation.UnknownSession(Method, id))
        let route = session.Route!!
        let nativeId = route.NativeId
        let local = route.LocalContext
        let context = route.WorkingDirectory.Cwd
        let eventCount = route.Events.DurableEventCount()
        if plan.Trust { throw SessionCreate.Invalid("trustWorkingDirectory cannot be set on an already-live session.") }
        lock engine.SessionGate { engine.RequireResumeTargetLocked(session, connection, token) }

        var result JsonElement
        {
            using let settings = await session.ManagedSettingsMutex.AcquireAsync(token).ConfigureAwait(false)
            let narrowed = route.Tools.Policy.WarmResume(plan.Available, plan.Excluded)
            let readInputs = SessionCreate.PlanToolInputs(engine, nativeId, plan.Options, narrowed.Policy, plan.External, route.Tools.Inputs)
            let model = engine.ResolveWarmResumeModel(session, plan.Options)
            let resumed = host.ResumeLiveSession(connection, session, plan.Options, token)
            if resumed != session || resumed.Route != route || resumed.NativeId != nativeId || resumed.LocalContext != local {
                throw InvalidOperationException("active session handle changed")
            }
            let inputs = readInputs()
            let identity = model.Identity
            let bound = if identity != nil && identity.Provider == nil {
                route.Model.Providers.ResolveModel(identity.SelectionId)?.Identity
            } else { identity }
            let (surface, builtins) = inputs.Build(inputs.ResolveFacts(route, bound), narrowed.Policy, route.AgentTree.Depth == 0)
            let applied bool? = if plan.Options.TryGetProperty("permissionMode", out _) {
                host.AllowsResumePermissionMode(session, plan.Permission)
            } else { nil }
            using let writer = await route.StateLock.AcquireWriteAsync("configure warm resume", token).ConfigureAwait(false)
            if session.IsClosing || session.Route != route || session.AttachmentCloseClaimed {
                throw InvalidOperationException("active session handle changed")
            }
            route.Tools.Configuration = SessionToolConfiguration(narrowed.Policy, inputs, surface, builtins)
            session.ModelSelection = model
            let prior = route.Model.InitialSelection
            route.Model.InitialSelection = EventModelSelection(model.Model, identity?.Provider?.Id,
                prior?.ReasoningEffortModel, prior?.ReasoningEffortManaged, prior?.ContextTierManaged, nil,
                plan.Effort ?? prior?.ReasoningEffort, plan.Summary ?? prior?.ReasoningSummary, plan.Verbosity ?? prior?.Verbosity,
                if plan.Tier.ValueKind == JsonValueKind.Undefined { prior?.ContextTier ?? plan.Tier } else { plan.Tier })
            if plan.Options.TryGetProperty("mode", out _) { route.Mode.Current = plan.Mode }
            route.Settings.SkipCustomInstructions = SessionCreate.Flag(plan.Options, "skipCustomInstructions",
                route.Settings.SkipCustomInstructions)
            route.Settings.SkipEmbeddingRetrieval = SessionCreate.Flag(plan.Options, "skipEmbeddingRetrieval",
                route.Settings.SkipEmbeddingRetrieval)
            route.Permissions.TemporaryAllowAll = false
            if let allowed = applied {
                route.Permissions.Initial = if allowed { plan.Permission } else { InitialPermissionMode.Manual }
            }
            let (descriptor, reply) = ResumeDescriptor(route, plan, narrowed.DroppedAvailableTools, applied)
            route.Identity.Metadata = route.Identity.Metadata with { Descriptor = descriptor }
            result = reply
        }

        var replay SessionEventEnvelope? = nil
        if !plan.Disable {
            let builder = SessionResumeEventBuilder(SessionLifecycleNotification.FormatTime(engine.Clock.GetUtcNow()), eventCount)
            let _ = builder.WithRuntimeInstanceId(engine.RuntimeInstanceId.ToString("D"))
            if context != nil { let _ = builder.WithContext(WorkingDirectoryContextBuilder(context)) }
            let emission = EventEmission(builder.EventType, builder.BuildRawData(), false) with {
                ResumeReplyConnection = if dispatch == nil { nil } else { connection.ConnectionId },
                JoinedActiveWork = session.TurnCancellation.HasActiveRun
            }
            let record = await route.Events.EmitAsync(id, emission, CancellationToken.None).ConfigureAwait(false)
            if dispatch != nil {
                await route.Events.DrainAsync().ConfigureAwait(false)
                await session.EventDelivery.DrainBeforeReplayAsync().ConfigureAwait(false)
                replay = route.Events.ExternalizeLive(record)
            }
        }

        lock engine.SessionGate {
            engine.RequireResumeTargetLocked(session, connection, CancellationToken.None)
            connection.AttachResumedSessionLocked(session, plan.Options, plan.Features.Callbacks, dispatch)
            session.TouchActivityLocked()
            if dispatch != nil && replay != nil && engine.Router.FindOutbound(SessionEventDelivery.Method) != nil {
                dispatch.QueueAfterResponse(SessionEventDelivery.Encode(id, replay))
            }
        }
        return result
    }

    private func ResumeDescriptor(route LiveSession, plan WarmResumeOptions, dropped ImmutableArray[string],
                                  applied bool?) (JsonElement, JsonElement) {
        let ambient = route.PromptInputs.ApplyResume(plan.Options)
        let contract = SessionCreatePlan.Describe(route, ambient.Ambient, ambient.Capabilities,
            ambient.Callbacks.Contains("requestElicitation"))
        if dropped.IsEmpty && applied == nil { return (contract, contract) }
        let result = JsonNode.Parse(contract.GetRawText())!!.AsObject()
        if !dropped.IsEmpty {
            let names = JsonArray()
            let items IList[JsonNode?] = names
            for name in dropped { items.Add(JsonValue.Create(name)) }
            result["sessionConfiguration"]!!.AsObject()["droppedAvailableTools"] = names
        }
        if let succeeded = applied {
            let permission = JsonObject()
            permission["success"] = JsonValue.Create(succeeded)
            permission["mode"] = JsonValue.Create(SessionCreate.PermissionName(route.Permissions.Initial))
            result["permissionModeResult"] = permission
        }
        return (contract, JsonElement.Parse(result.ToJsonString()))
    }
}

internal sealed class WarmResumeOptions(options JsonElement) {
    internal let Options JsonElement = options
    internal let Available ImmutableArray[string] = SessionCreate.Names(options, "availableTools")
    internal let Excluded ImmutableArray[string] = SessionCreate.Names(options, "excludedTools")
    internal let External JsonElement = SessionCreate.ExternalTools(options)
    internal let Disable bool = SessionCreate.Flag(options, "disableResume")
    internal let Features SessionCreateFeatures = SessionCreate.ReadFeatures(options)
    internal let Mode SessionMode = SessionCreate.ReadMode(options)
    internal let Permission InitialPermissionMode = SessionCreate.ReadPermission(options)
    internal let Effort string? = SessionCreate.OptionText(options, "reasoningEffort")
    internal let Summary string? = SessionCreate.OptionalEnum(options, "reasoningSummary", []string{"none", "concise", "detailed"})
    internal let Verbosity string? = SessionCreate.OptionalEnum(options, "verbosity", []string{"low", "medium", "high"})
    internal let Tier JsonElement = SessionCreate.ContextTier(options)
    internal let Trust bool = Validate(options)

    shared {
        private func Validate(options JsonElement) bool {
            let (_, trust) = SessionCreate.ReadWorkingDirectory(options)
            let _ = SessionCreate.Flag(options, "continuePendingWork")
            let _ = SessionCreate.Flag(options, "continueInterruptedRun")
            let _ = SessionCreate.Flag(options, "isExperimentalMode")
            let _ = SessionCreate.InfiniteSessions(options)
            let _ = TurnLoopConfig.ReadRetryCodes(options)
            let _ = FeatureFlagResolver.ReadOverrides(options, "featureFlags")
            let _ = SessionProviderOptions.Read(options)
            let _ = SessionCreate.Names(options, "requestedTools")
            if !options.TryGetProperty("provider", out _) { let _ = SessionCreate.OptionText(options, "model") }
            SessionCreate.ValidateAgents(options, "excludedBuiltinAgents")
            SessionCreate.ValidateAgents(options, "includedBuiltinAgents")
            SessionCreate.ValidateOptions(options)
            return trust
        }
    }
}
