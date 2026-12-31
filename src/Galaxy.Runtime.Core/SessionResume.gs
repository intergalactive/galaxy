package Galaxy.Runtime.Core

import Galaxy.Base.Concurrency
import Galaxy.Base.Configuration
import Galaxy.Base.Protocol
import Galaxy.Contracts
import Galaxy.Runtime.Core.Events
import Galaxy.Runtime.Core.Providers
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.IO
import System.Linq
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

    internal func ResumeAsync(connection ConnectionScope, options JsonElement, token CancellationToken,
                              rawOptions ReadOnlyMemory[uint8] = default(ReadOnlyMemory[uint8])) Task[JsonElement] {
        if options.ValueKind != JsonValueKind.Object { throw SessionCreate.Invalid("Session options must be an object.") }
        let id = SessionCreate.OptionText(options, "sessionId")
        if !SessionId.IsValid(id) { throw SessionCreate.Invalid("sessionId must be a valid session ID.") }
        let optionsPlan = WarmResumeOptions(options, LargeOutputConfig.PrepareOption(options, rawOptions))
        let engine = connection.Engine
        let dispatch = RuntimeContext.Dispatch.Current
        return engine.Routes.Lifecycle.RunSessionAsync[JsonElement](id!!, true, false,
            _ -> ResumeLiveAsync(connection, id!!, optionsPlan, dispatch, token), token)
    }

    private async func ResumeLiveAsync(connection ConnectionScope, id string, plan WarmResumeOptions,
                                       dispatch RequestDispatch?, token CancellationToken) Task[JsonElement] {
        let engine = connection.Engine
        let host = engine.Process.SessionHost
        let session = engine.FindOpenableSession(id) ?? throw StructuredRequestException(SessionPreparation.UnknownSession(Method, id))
        let route = session.Route!!
        let nativeId = route.NativeId
        let local = route.LocalContext
        let context = route.WorkingDirectory.Cwd
        if plan.Trust { throw SessionCreate.Invalid("trustWorkingDirectory cannot be set on an already-live session.") }
        ValidateWorkingDirectory(plan.RequestedCwd, context)
        using let settings = await session.ManagedSettingsMutex.AcquireAsync(token).ConfigureAwait(false)
        var target SessionAttachment? = nil
        var isNew = false
        var eventCount int64 = 0
        var accepted = false
        var reference SessionRouteReference? = nil
        let reply = dispatch?.ResumeReply
        try {
            lock engine.SessionGate {
                engine.RequireResumeTargetLocked(session, connection, token)
                let (cursor, count) = route.Events.CaptureResumeBaseline()
                let (attachment, added) = connection.StageResumeLocked(session, plan.Options, cursor)
                target = attachment
                isNew = added
                eventCount = count
            }
            let model = engine.ResolveWarmResumeModel(session, plan.Options)
            let resumed = host.ResumeLiveSession(connection, session, plan.Options, token)
            if resumed != session || resumed.Route != route || resumed.NativeId != nativeId || resumed.LocalContext != local {
                throw InvalidOperationException("active session handle changed")
            }
            var previous SessionToolConfiguration
            var registrations ImmutableArray[ExternalToolRegistration]
            lock engine.SessionGate {
                previous = route.Tools.ReadConfiguration(route)
                registrations = if plan.External.Wire.ValueKind == JsonValueKind.Undefined { previous.Registrations }
                    else { route.Tools.PlanExternalLocked(previous, connection, plan.External.Tools) }
            }
            let narrowed = previous.Policy.WarmResume(plan.Available, plan.Excluded)
            let external = if registrations.IsDefaultOrEmpty { default(JsonElement) } else {
                ExternalToolDefinitions.WireFor(ImmutableArray.CreateRange(registrations.SelectMany(item -> item.Tools)))
            }
            let readInputs = SessionCreate.PlanToolInputs(engine, nativeId, plan.Options, narrowed.Policy, external, previous.Inputs)
            let inputs = readInputs()
            let identity = model.Identity
            let bound = if identity != nil && identity.Provider == nil {
                route.Model.Providers.ResolveModel(identity.SelectionId)?.Identity
            } else { identity }
            let prompt = route.PromptInputs.PrepareResume(plan.Options)
            let notifications = route.Services.ShellNotificationsAfterResume(
                prompt.Features.Capabilities.Contains("system-notifications"))
            let basis = SessionToolConfiguration(narrowed.Policy, inputs)
            if !plan.External.Tools.IsEmpty {
                let offered = basis.BuildSurface(route, bound, shellNotifications: notifications).Surface!!
                ExternalToolDefinitions.ValidateClashes(plan.External.Tools, offered.Tools)
            }
            let tools = basis.WithRegistrations(registrations).BuildSurface(route, bound, diagnostics: true,
                shellNotifications: notifications)
            let applied bool? = if plan.Options.TryGetProperty("permissionMode", out _) {
                host.AllowsResumePermissionMode(session, plan.Permission)
            } else { nil }
            let prior = route.Model.InitialSelection
            let selection = EventModelSelection(model.Model, identity?.Provider?.Id,
                prior?.ReasoningEffortModel, prior?.ReasoningEffortManaged, prior?.ContextTierManaged, nil,
                plan.Effort ?? prior?.ReasoningEffort, plan.Summary ?? prior?.ReasoningSummary, plan.Verbosity ?? prior?.Verbosity,
                if plan.Tier.ValueKind == JsonValueKind.Undefined { prior?.ContextTier ?? plan.Tier } else { plan.Tier })
            let (descriptor, result) = ResumeDescriptor(route, plan, tools, selection, prompt.Features, narrowed.DroppedAvailableTools,
                applied, bound, session.TurnLoop with { SamplingSeed = plan.SamplingSeed ?? session.TurnLoop.SamplingSeed })
            let emission = if plan.Disable { nil } else {
                let builder = SessionResumeEventBuilder(SessionLifecycleNotification.FormatTime(engine.Clock.GetUtcNow()), eventCount)
                let _ = builder.WithRuntimeInstanceId(engine.RuntimeInstanceId.ToString("D"))
                if context != nil { let _ = builder.WithContext(WorkingDirectoryContextBuilder(context)) }
                EventEmission(builder.EventType, builder.BuildRawData(), false) with {
                    ResumeReplyConnection = if reply == nil || engine.Router.FindOutbound(SessionEventDelivery.Method) == nil {
                        nil
                    } else { connection.ConnectionId },
                    JoinedActiveWork = session.TurnCancellation.HasActiveRun,
                    ResumeSelection = selection
                }
            }
            if let pause = dispatch?.BeforeResumeReply { await pause(token).ConfigureAwait(false) }
            lock engine.SessionGate { reference = connection.ReserveResumeOwnerLocked(target) }
            using let writer = await route.StateLock.AcquireWriteAsync("configure warm resume", token).ConfigureAwait(false)
            if reply != nil {
                await route.Events.DrainAsync().WaitAsync(TimeSpan.FromSeconds(5), engine.Clock, token).ConfigureAwait(false)
                await session.EventDelivery.DrainForResumeAsync(token).ConfigureAwait(false)
            }
            let accept Action[ReadOnlyMemory[uint8]] = frame -> {
              lock engine.SessionGate {
                engine.RequireResumeCommitLocked(session, route, connection, token)
                if session.EventDelivery.HasFailed || target?.IsAttached == false {
                    throw InvalidOperationException("Session event delivery failed before the resume reply.")
                }
                if target?.ResumeOverflowed == true {
                    throw InvalidOperationException("Resume delivery overflowed; reattach and resync session events.")
                }
                if reference == nil && connection.RequiresResumeOwnerLocked(target) {
                    throw InvalidOperationException("Connection ownership changed during warm resume; retry.")
                }
                if !Object.ReferenceEquals(route.Tools.ReadConfiguration(route), previous) {
                    throw InvalidOperationException("Session tool registrations changed during warm resume; retry.")
                }
                if reply != nil {
                    let frames = List[ReadOnlyMemory[uint8]]()
                    target?.ResumeGate?.AppendTo(frames)
                    if !frame.IsEmpty { frames.Add(frame) }
                    if !reply(result, frames) { throw InvalidOperationException("Could not enqueue the resume reply.") }
                    dispatch!!.ResumeReplyAccepted = true
                }
                route.Tools.Configuration = tools
                route.Services.ConfigureShells(plan.Shells)
                route.Services.SetShellNotifications(prompt.Features.Capabilities.Contains("system-notifications"))
                if plan.External.Wire.ValueKind != JsonValueKind.Undefined {
                    connection.TrackDirectExternalToolsLocked(session, !plan.External.Tools.IsEmpty)
                }
                if !Object.ReferenceEquals(model, session.ModelSelection) { route.Tools.EffectiveModel = nil }
                session.ModelSelection = model
                route.Model.InitialSelection = selection
                if plan.Options.TryGetProperty("mode", out _) { route.Mode.Current = plan.Mode }
                route.Settings.SkipCustomInstructions = SessionCreate.Flag(plan.Options, "skipCustomInstructions",
                    route.Settings.SkipCustomInstructions)
                route.Settings.SkipEmbeddingRetrieval = SessionCreate.Flag(plan.Options, "skipEmbeddingRetrieval",
                    route.Settings.SkipEmbeddingRetrieval)
                route.Permissions.TemporaryAllowAll = false
                if let allowed = applied {
                    route.Permissions.Initial = if allowed { plan.Permission } else { InitialPermissionMode.Manual }
                }
                let current = session.TurnLoop
                let generationOverride = !connection.IsExtension && plan.Options.TryGetProperty("streaming", out _)
                let streaming = if !generationOverride { current.Streaming } else {
                    EventEmissionFields.BooleanOption(plan.Options, "streaming", current.Streaming)
                }
                if plan.RetryCodes != nil || generationOverride || plan.SamplingSeed != nil {
                    session.TurnLoop = current with { ErrorCodesToRetry = plan.RetryCodes ?? current.ErrorCodesToRetry,
                        Streaming = streaming, SamplingSeed = plan.SamplingSeed ?? current.SamplingSeed }
                    if generationOverride { route.Events.SetStreaming(streaming) }
                }
                route.PromptInputs.CommitResume(prompt)
                if let largeOutput = plan.LargeOutput { route.LargeOutput.Session = largeOutput }
                route.Identity.Metadata = route.Identity.Metadata with { Descriptor = descriptor }
                if target != nil {
                    connection.CommitResumeLocked(target, plan.Options, plan.Features.Callbacks, reply != nil, reference)
                    reference = nil
                }
                session.TouchActivityLocked()
                accepted = true
              }
            }
            if emission != nil { route.Events.CommitResume(emission, accept, token) }
            else { accept(ReadOnlyMemory[uint8].Empty) }
            return result
        } finally {
            reference?.Dispose()
            if !accepted && target != nil { connection.AbortResume(target, isNew) }
        }
    }

    private func ValidateWorkingDirectory(requested string?, current string?) {
        if requested == nil { return }
        let comparison = if OperatingSystem.IsWindows() { StringComparison.OrdinalIgnoreCase } else { StringComparison.Ordinal }
        if current == nil || !String.Equals(Path.TrimEndingDirectorySeparator(Path.GetFullPath(requested)),
            Path.TrimEndingDirectorySeparator(Path.GetFullPath(current)), comparison) {
            throw SessionCreate.Invalid("Cannot change workingDirectory on warm resume.")
        }
    }

    private func ResumeDescriptor(route LiveSession, plan WarmResumeOptions, tools SessionToolConfiguration,
                                  selection EventModelSelection, ambient SessionCreateFeatures, dropped ImmutableArray[string],
                                  applied bool?, identity ModelIdentity?, loop TurnLoopConfig) (JsonElement, JsonElement) {
        let contract = SessionCreatePlan.DescribeConfiguration(route, ambient.Ambient, ambient.Capabilities,
            ambient.Callbacks.Contains("requestElicitation"), tools, selection, identity, loop)
        if dropped.IsEmpty && applied == nil { return (contract, contract) }
        let result = JsonNode.Parse(contract.GetRawText(), nil, SessionCreatePlan.DescriptorDocument)!!.AsObject()
        if !dropped.IsEmpty {
            let names = JsonArray()
            let items IList[JsonNode?] = names
            for name in dropped { items.Add(JsonValue.Create(name)) }
            result["sessionConfiguration"]!!.AsObject()["droppedAvailableTools"] = names
        }
        if let succeeded = applied {
            let permission = JsonObject()
            permission["success"] = JsonValue.Create(succeeded)
            permission["mode"] = JsonValue.Create(SessionCreate.PermissionName(if succeeded { plan.Permission } else { InitialPermissionMode.Manual }))
            result["permissionModeResult"] = permission
        }
        return (contract, JsonElement.Parse(result.ToJsonString(), SessionCreatePlan.DescriptorDocument))
    }
}

internal sealed class WarmResumeOptions(options JsonElement, largeOutput LargeOutputConfig?) {
    internal let LargeOutput LargeOutputConfig? = largeOutput
    internal let Shells ShellOptions = ShellOptions.Read(options, ShellOptions.PlatformShell)
    internal let Options JsonElement = options
    internal let Available ImmutableArray[string] = SessionCreate.Names(options, "availableTools")
    internal let Excluded ImmutableArray[string] = SessionCreate.Names(options, "excludedTools")
    internal let External ExternalToolDefinitions = ExternalToolDefinitions.Read(options)
    internal let Disable bool = SessionCreate.Flag(options, "disableResume")
    internal let Features SessionCreateFeatures = SessionCreate.ReadFeatures(options)
    internal let Mode SessionMode = SessionCreate.ReadMode(options)
    internal let Permission InitialPermissionMode = SessionCreate.ReadPermission(options)
    internal let Effort string? = SessionCreate.OptionText(options, "reasoningEffort")
    internal let Summary string? = SessionCreate.OptionalEnum(options, "reasoningSummary", []string{"none", "concise", "detailed"})
    internal let Verbosity string? = SessionCreate.OptionalEnum(options, "verbosity", []string{"low", "medium", "high"})
    internal let Tier JsonElement = SessionCreate.ContextTier(options)
    internal let RetryCodes ImmutableArray[RetryStatusRange]? = TurnLoopConfig.ReadRetryCodes(options)
    internal let SamplingSeed int64? = TurnLoopConfig.ReadSamplingSeed(options)
    private let directoryOptions (string?, bool) = Validate(options)
    internal prop RequestedCwd string? -> directoryOptions.Item1
    internal prop Trust bool -> directoryOptions.Item2

    shared {
        private func Validate(options JsonElement) (string?, bool) {
            let directory = SessionCreate.ReadWorkingDirectory(options)
            let _ = SessionCreate.Flag(options, "continuePendingWork")
            let _ = SessionCreate.Flag(options, "continueInterruptedRun")
            let _ = SessionCreate.Flag(options, "isExperimentalMode")
            let _ = SessionCreate.InfiniteSessions(options)
            let _ = FeatureFlagResolver.ReadOverrides(options, "featureFlags")
            let _ = SessionProviderOptions.Read(options)
            let _ = SessionCreate.Names(options, "requestedTools")
            if !options.TryGetProperty("provider", out _) { let _ = SessionCreate.OptionText(options, "model") }
            SessionCreate.ValidateAgents(options, "excludedBuiltinAgents")
            SessionCreate.ValidateAgents(options, "includedBuiltinAgents")
            SessionCreate.ValidateOptions(options)
            return directory
        }
    }
}
