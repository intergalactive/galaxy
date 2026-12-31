package Galaxy.Runtime.Core

import Galaxy.Base.Concurrency
import Galaxy.Base.Configuration
import Galaxy.Base.Processes
import Galaxy.Contracts
import Galaxy.Runtime.Core.Events
import Galaxy.Runtime.Core.Providers
import System
import System.Collections.Immutable
import System.IO
import System.Text.Json
import System.Threading
import System.Threading.Tasks

internal shared class SessionOptionsRpc {
    internal const UpdateMethod string = "session.options.update"
    internal const SetDirectoryMethod string = "session.metadata.setWorkingDirectory"
    internal const GetDirectoryMethod string = "session.metadata.getWorkingDirectoryContext"

    internal func Register(registry NativeHandlerRegistry) {
        registry.RegisterSessionWithConnection(UpdateMethod, (connection, session, args, token) ->
            ApplyAsync(connection, session.Route!!, args, true, token))
        registry.RegisterSessionWithConnection(SetDirectoryMethod, (connection, session, args, token) ->
            ApplyAsync(connection, session.Route!!, args, false, token))
        registry.RegisterSessionWithScope(GetDirectoryMethod, (session, _, token) -> {
            token.ThrowIfCancellationRequested()
            return Task.FromResult(ContextJson(session.Route!!.WorkingDirectory.Context))
        })
    }

    private async func ApplyAsync(connection ConnectionScope, route LiveSession, args JsonElement, options bool,
                                  token CancellationToken) Task[JsonElement] {
        if args.ValueKind != JsonValueKind.Object { throw SessionCreate.Invalid("Session options must be an object.") }
        let cwd = SessionCreate.ReadDirectoryPath(args, "workingDirectory")
        if !options && cwd == nil { throw SessionCreate.Invalid("workingDirectory is required.") }
        if options { Validate(args) }
        let external = ExternalToolDefinitions.Read(if options { args } else { empty })
        let selection = route.Scope
        let engine = selection.Engine
        let directory = route.WorkingDirectory
        var target BoundExecutionTarget? = nil
        var version int64 = 0
        {
            using let owner = LockOwnerScope.Enter()
            using let writer = await route.StateLock.AcquireWriteAsync("update session options", token).ConfigureAwait(false)
            let currentCwd = directory.Context.Cwd
            let compare = if OperatingSystem.IsWindows() { StringComparison.OrdinalIgnoreCase } else { StringComparison.Ordinal }
            let requestedCwd = if string.Equals(cwd, currentCwd, compare) { currentCwd } else { cwd }
            let patch = if options { SessionOptionsPatch.Read(args, requestedCwd, external.Wire) }
                        else { SessionOptionsPatch.Directory(requestedCwd!!) }
            var current = route.Settings.LiveOptions.SetItem("workingDirectory", SessionOptionsPatch.Text(currentCwd))
            if external.Wire.ValueKind != JsonValueKind.Undefined {
                lock engine.SessionGate {
                    let config = route.Tools.ReadConfiguration(route)
                    current = current.SetItem("tools", RegisteredTools(config, connection))
                }
            }
            let plan = patch.Plan(if selection.ModelSelection.Model == nil { current } else {
                current.SetItem("model", SessionOptionsPatch.Text(selection.ModelSelection.Model!!))
            })
            if plan.Changes.IsEmpty { return if options { success } else { empty } }
            if plan.Has(SessionOptionEffects.Cwd) {
                target = directory.TargetForPath(engine.Execution, cwd!!)
                if !(await IsDirectoryAsync(target, cwd!!, token).ConfigureAwait(false)) {
                    throw SessionCreate.Invalid("workingDirectory must name an accessible directory.")
                }
            }
            let changes = plan.ChangedOptions()
            let model = if plan.Has(SessionOptionEffects.Model) { engine.ResolveWarmResumeModel(selection, changes) }
                        else { selection.ModelSelection }
            let old = route.Model.InitialSelection
            let next = PlanSelection(old, model, plan)
            let selectionChanged = plan.Has(SessionOptionEffects.Model | SessionOptionEffects.Reasoning | SessionOptionEffects.ContextTier)
            let prompt = if plan.Has(SessionOptionEffects.Capabilities) || plan.Changes.ContainsKey("requestedTools") {
                route.PromptInputs.PrepareResume(changes)
            } else { nil }
            let shells = if plan.Has(SessionOptionEffects.Shell) { ShellOptions.Read(changes, ShellOptions.PlatformShell) } else { nil }
            let skip = SessionCreate.Flag(changes, "skipCustomInstructions", route.Settings.SkipCustomInstructions)
            lock engine.SessionGate {
                engine.RequireResumeCommitLocked(selection, route, connection, token)
                if plan.Has(SessionOptionEffects.ToolDefinitions | SessionOptionEffects.Model) {
                    ApplyTools(route, connection, plan, changes, model, external)
                }
                if shells != nil { route.Services.ConfigureShells(shells) }
                if prompt != nil {
                    route.PromptInputs.CommitResume(prompt)
                    route.Services.SetShellNotifications(prompt.Features.Capabilities.Contains("system-notifications"))
                }
                if plan.Has(SessionOptionEffects.Model) {
                    selection.ModelSelection = model
                    route.Tools.EffectiveModel = nil
                }
                if selectionChanged {
                    route.Model.InitialSelection = next
                }
                route.Settings.SkipCustomInstructions = skip
                route.Settings.LiveOptions = plan.Values
                if target != nil { version = directory.Transition(cwd!!) }
            }
            if target != nil { PublishDirectory(route, directory.Context) }
            if selectionChanged && next.Model != nil {
                Publish(route, () -> EventEmission("session.model_change", empty, false) with { ResumeSelection = next })
            }
            if plan.Has(SessionOptionEffects.ToolDefinitions) {
                Publish(route, () -> {
                    let updated = SessionToolsUpdatedEventBuilder(next.Model ?? "")
                    return EventEmission(updated.EventType, updated.BuildRawData(), true)
                })
            }
            if plan.Effects != SessionOptionEffects.None { route.Settings.OptionEffectsForTest?.Invoke(plan.Effects) }
        }
        if target != nil {
            await RefreshAsync(route, target, cwd!!, version).ConfigureAwait(false)
        }
        return if options { success } else { empty }
    }

    private func RegisteredTools(config SessionToolConfiguration, owner ConnectionScope) JsonElement {
        if !config.Registrations.IsDefaultOrEmpty {
            for entry in config.Registrations {
                if entry.LiveOwner() == owner { return ExternalToolDefinitions.WireFor(entry.Tools) }
            }
        }
        return emptyTools
    }

    private async func IsDirectoryAsync(target BoundExecutionTarget, cwd string, token CancellationToken) Task[bool] {
        try {
            let info = await target.Files().StatAsync(cwd, token).ConfigureAwait(false)
            return info?.Kind == WorkspaceEntryKind.Directory
        } catch (error Exception) when error is IOException or UnauthorizedAccessException {
            return false
        }
    }

    private func Validate(args JsonElement) {
        if args.TryGetProperty("codeIndex", out _) { throw SessionCreate.Invalid("codeIndex cannot be updated on a live session.") }
        let _ = SessionCreate.OptionalEnum(args, "mcpServersMergeMode",
            []string{"merge-discovery", "refresh-discovery", "merge-defaults", "merge-extension"})
        let _ = SessionCreate.OptionText(args, "model")
        let _ = SessionCreate.Text(args, "reasoningEffort")
        let _ = SessionCreate.OptionalEnum(args, "reasoningSummary", []string{"none", "concise", "detailed"})
        let _ = SessionCreate.OptionalEnum(args, "verbosity", []string{"low", "medium", "high"})
        let _ = SessionCreate.ContextTier(args)
        SessionCreate.ValidateAgents(args, "includedBuiltinAgents")
        SessionCreate.ValidateAgents(args, "excludedBuiltinAgents")
        for field in []string{"availableTools", "excludedTools", "requestedTools", "sessionCapabilities"} {
            let _ = SessionCreate.Names(args, field)
        }
        let _ = SessionCreate.Flag(args, "skipCustomInstructions")
        ValidateStoredOptions(args)
        if args.TryGetProperty("mcpServers", out let servers) && servers.ValueKind != JsonValueKind.Object {
            throw SessionCreate.Invalid("mcpServers must be an object.")
        }
    }

    internal func ValidateStoredOptions(args JsonElement) {
        let _ = SessionCreate.Flag(args, "manageScheduleEnabled")
        let _ = SessionCreate.Flag(args, "enableCitations")
        for path in SessionCreate.Names(args, "additionalDirectories") {
            if !Path.IsPathFullyQualified(path) || path.Contains('\0') {
                throw SessionCreate.Invalid("additionalDirectories must contain absolute paths.")
            }
        }
        if args.TryGetProperty("coauthor", out let coauthor) && coauthor.ValueKind != JsonValueKind.Null {
            if coauthor.ValueKind != JsonValueKind.Object || String.IsNullOrWhiteSpace(SessionCreate.OptionText(coauthor, "login")) ||
               String.IsNullOrWhiteSpace(SessionCreate.OptionText(coauthor, "email")) {
                throw SessionCreate.Invalid("coauthor must contain login and email.")
            }
        }
        if args.TryGetProperty("modelCapabilities", out let capabilities) &&
            capabilities.ValueKind is not (JsonValueKind.Object or JsonValueKind.Null) {
            throw SessionCreate.Invalid("modelCapabilities must be an object or null.")
        }
        if args.TryGetProperty("maxInlineBinaryBytes", out let max) &&
            (max.ValueKind != JsonValueKind.Number || !max.TryGetInt32(out let bytes) || bytes < 0) {
            throw SessionCreate.Invalid("maxInlineBinaryBytes must be a nonnegative integer.")
        }
    }

    private func PlanSelection(previous EventModelSelection?, model ModelSelectionResult,
                               plan SessionOptionPlan) EventModelSelection {
        return EventModelSelection(model.Model, model.Identity?.Provider?.Id,
            previous?.ReasoningEffortModel, previous?.ReasoningEffortManaged, previous?.ContextTierManaged, nil,
            Text(plan, "reasoningEffort", previous?.ReasoningEffort),
            Text(plan, "reasoningSummary", previous?.ReasoningSummary),
            Text(plan, "verbosity", previous?.Verbosity),
            if plan.Changes.TryGetValue("contextTier", out let tier) { tier }
            else { previous?.ContextTier ?? default(JsonElement) })
    }

    private func Text(plan SessionOptionPlan, field string, previous string?) string? ->
        if plan.Changes.TryGetValue(field, out let value) {
            if value.ValueKind == JsonValueKind.String { SessionId.ReadString(value) } else { nil }
        } else { previous }

    private func ApplyTools(route LiveSession, connection ConnectionScope, plan SessionOptionPlan, args JsonElement,
                            model ModelSelectionResult, external ExternalToolDefinitions) {
        let current = route.Tools.ReadConfiguration(route)
        let available = if plan.Changes.ContainsKey("availableTools") { SessionCreate.Names(args, "availableTools") }
                        else { current.Policy.Available }
        let excluded = if plan.Changes.ContainsKey("excludedTools") { SessionCreate.Names(args, "excludedTools") }
                       else { current.Policy.Excluded }
        let policy = if !plan.Changes.ContainsKey("availableTools") && !plan.Changes.ContainsKey("excludedTools") {
            current.Policy
        } else if let ceiling = route.Settings.ToolCeiling { ceiling.Narrow(available, excluded) }
          else { SessionToolPolicy(available, excluded) }
        let _ = SessionCreate.PlanToolInputs(route.Scope.Engine, route.Scope.NativeId, args, policy, external.Wire, current.Inputs)
        let inputs = if plan.Changes.ContainsKey("requestedTools") {
            current.Inputs?.WithRequested(SessionCreate.Names(args, "requestedTools"))
        } else { current.Inputs }
        let basis = current with { Policy = policy, Inputs = inputs }
        let replace = plan.Changes.ContainsKey("tools")
        let registrations = if replace {
            if !connection.CanSetExternalToolsLocked(route.Scope) {
                throw SessionCreate.Invalid("Attach to the session before registering external tools.")
            }
            if !external.Tools.IsEmpty {
                if let offered = basis.WithRegistrations(ImmutableArray[ExternalToolRegistration].Empty)
                    .BuildSurface(route, model.Identity).Surface {
                    ExternalToolDefinitions.ValidateClashes(external.Tools, offered.Tools)
                }
            }
            route.Tools.PlanExternalLocked(basis, connection, external.Tools)
        } else { current.Registrations }
        let updated = basis.WithRegistrations(registrations).BuildSurface(route, model.Identity)
        route.Tools.Configuration = updated
        if replace {
            connection.TrackDirectExternalToolsLocked(route.Scope, !external.Tools.IsEmpty)
            route.Tools.ExternalRevision++
            route.Tools.ExternalReplacementTools = updated.Inputs?.ExternalTools ?? ImmutableArray[SessionTool].Empty
            let update = ExternalToolUpdate(route.Tools.ExternalRevision, model.Model)
            route.Tools.LastExternalUpdate = update
            route.Events.MarkExternalToolUpdate(update)
        }
    }

    private async func RefreshAsync(route LiveSession, target BoundExecutionTarget, cwd string, version int64) Task {
        let lifetime = route.Scope.Tasks.Token
        try {
            let context = await ReadGitContextAsync(route, target, cwd, lifetime).ConfigureAwait(false)
            using let owner = LockOwnerScope.Enter()
            using let writer = await route.StateLock.AcquireWriteAsync("settle working directory", lifetime).ConfigureAwait(false)
            if route.WorkingDirectory.Settle(version, context) {
                PublishDirectory(route, context)
            }
        } catch (OperationCanceledException) when lifetime.IsCancellationRequested {
            return
        } catch (failure Exception) {
            ReportPostCommitFailure(route, "refresh working-directory context", failure)
        }
    }

    private async func ReadGitContextAsync(route LiveSession, target BoundExecutionTarget, cwd string,
                                           token CancellationToken) Task[SessionDirectoryContext] {
        let engine = route.Scope.Engine
        using let deadline = CancellationTokenSource(TimeSpan.FromSeconds(120), engine.Clock)
        using let stopping = CancellationTokenSource.CreateLinkedTokenSource(token, deadline.Token)
        try {
            let refresh = route.WorkingDirectory.RefreshForTest
            let pending = if refresh == nil { WorkingDirectoryGit.RefreshAsync(engine, target, cwd, stopping.Token) }
                          else { refresh(cwd, stopping.Token) }
            return await pending.ConfigureAwait(false)
        } catch (OperationCanceledException) when !token.IsCancellationRequested && deadline.IsCancellationRequested {
            return SessionDirectoryContext(cwd)
        } catch (error Exception) when error is GitFailure or IOException or UnauthorizedAccessException {
            engine.Process.Logging.Write(RuntimeLogLevel.Debug, "Galaxy.Runtime.Core.SessionOptionsRpc",
                "Could not read working-directory Git context: ${error.GetType().Name}", engine: engine)
            return SessionDirectoryContext(cwd)
        }
    }

    private func PublishDirectory(route LiveSession, context SessionDirectoryContext) ->
        Publish(route, () -> EventEmission("session.context_changed", ContextJson(context), false))

    private func Publish(route LiveSession, build Func[EventEmission]) {
        try {
            route.Events.CommitUnderWriter(build(), CancellationToken.None)
        } catch (failure Exception) {
            ReportPostCommitFailure(route, "publish session option change", failure)
        }
    }

    private func ReportPostCommitFailure(route LiveSession, operation string, failure Exception) {
        let engine = route.Scope.Engine
        engine.Process.Logging.Write(RuntimeLogLevel.Warn, "Galaxy.Runtime.Core.SessionOptionsRpc",
            "Could not $operation after commit: ${failure.GetType().Name}", engine: engine)
    }

    private func ContextJson(context SessionDirectoryContext) JsonElement ->
        JsonSerializer.SerializeToElement(context.ToWire(), SessionEventsJsonContext.Default.WorkingDirectoryContext)

    private let empty JsonElement = JsonElement.Parse("{}", JsonDocumentOptions{MaxDepth: 2})
    private let emptyTools JsonElement = JsonElement.Parse("[]", JsonDocumentOptions{MaxDepth: 2})
    private let success JsonElement = JsonElement.Parse("{\"success\":true}", JsonDocumentOptions{MaxDepth: 2})
}
