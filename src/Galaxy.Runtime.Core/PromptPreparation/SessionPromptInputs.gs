package Galaxy.Runtime.Core.PromptPreparation

import Galaxy.Base
import Galaxy.Base.Configuration
import Galaxy.Runtime.Core.Events
import Galaxy.Runtime.Core.Providers
import System
import System.Collections.Generic
import System.Linq
import System.Text.Json
import System.Text.Json.Nodes

internal sealed class SessionPromptInputs(session LiveSession, options JsonElement,
                                        readKnob Func[string, string?]) {
    private let promptOptions JsonElement = SelectOptions(options)
    private let externalToolsDigest string? = Digest(Member(options, "tools"))
    private let features SessionCreateFeatures = SessionCreate.ReadFeatures(if options.ValueKind == JsonValueKind.Object {
        options
    } else { JsonElement.Parse("{}") })

    internal func Capture(work TurnRunWork) JsonElement {
        let owner = session.Scope
        let selected = owner.ModelSelection.Identity
        let effectiveId = work.Config.Model ?? selected?.SelectionId
        let model = if let id = effectiveId { owner.Providers.ResolveModel(id) } else { nil }
        let effective = model?.Identity ?? (if selected?.SelectionId == effectiveId { selected } else { nil })
        let mode = work.AgentMode ?? session.Mode.Current.ToString().ToLowerInvariant()
        let config = Member(promptOptions, "systemMessage")
        let providerConfig = model?.SystemMessage ?? default(JsonElement)
        let windows = OperatingSystem.IsWindows()
        let assembler = JsonObject()
        assembler["version"] = JsonValue.Create(BuildIdentity.Version)
        assembler["currentWorkingDirectory"] = JsonValue.Create(session.WorkingDirectory.Cwd ?? "")
        assembler["osType"] = JsonValue.Create(if windows { "windows" } else if OperatingSystem.IsMacOS() { "macos" } else { "linux" })
        assembler["isWindows"] = JsonValue.Create(windows)
        assembler["additionalDirectories"] = Strings(owner.Engine.PromptAdditionalDirectories)
        assembler["modelId"] = JsonValue.Create(effectiveId)
        assembler["modelPolicyId"] = JsonValue.Create(effective?.BehaviorId)
        assembler["modelDisplayName"] = JsonValue.Create(model?.Entry.Name)
        assembler["hasInteractiveMode"] = JsonValue.Create(features.Capabilities.Contains("interactive-mode"))
        assembler["enableEnvironmentContext"] = Node(Member(features.Ambient, "enableEnvironmentContext"))
        // Only append text is rendered by the current assembler. Other layouts belong to later slices.
        let effectiveConfig = if providerConfig.ValueKind == JsonValueKind.Object { providerConfig } else { config }
        let appendMode = EventEmissionFields.Text(effectiveConfig, "mode")
        if appendMode == nil || appendMode == "append" {
            let content = Member(effectiveConfig, "content")
            if content.ValueKind == JsonValueKind.String { assembler["systemMessageContent"] = Node(content) }
        }

        let trailer = JsonObject()
        trailer["sessionId"] = JsonValue.Create(session.Key.Id)
        if let name = session.Identity.CreatingClientName { trailer["clientName"] = JsonValue.Create(name) }
        let identity = Member(promptOptions, "coauthor")
        if let login = EventEmissionFields.Text(identity, "login") {
            if let email = EventEmissionFields.Text(identity, "email") {
                let coauthor = JsonObject()
                coauthor["login"] = JsonValue.Create(login)
                coauthor["email"] = JsonValue.Create(email)
                trailer["coauthor"] = coauthor
            }
        }
        let settings = JsonObject()
        for field in owner.Settings.Values { settings[field.Key] = Node(field.Value) }
        let flags = JsonObject()
        for flag in owner.FeatureFlags.Snapshot().Values { flags[flag.Key] = JsonValue.Create(flag.Value) }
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
        let tools = session.Tools.Policy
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
        document["settings"] = settings
        document["featureFlags"] = flags
        document["capabilities"] = Strings(features.Capabilities.Distinct(StringComparer.Ordinal).OrderBy(name -> name, StringComparer.Ordinal))
        document["ambient"] = Node(features.Ambient)
        document["allowTools"] = Strings(tools.Available)
        document["denyTools"] = Strings(tools.Excluded)
        document["requestedTools"] = Node(Member(promptOptions, "requestedTools"))
        document["externalToolsDigest"] = JsonValue.Create(externalToolsDigest)
        document["systemMessageConfig"] = Node(config)
        document["providerSystemMessageConfig"] = Node(providerConfig)
        document["skipCustomInstructions"] = JsonValue.Create(session.Settings.SkipCustomInstructions)
        document["configSources"] = configSources
        document["environment"] = EnvironmentInputs(windows, readKnob)
        return JsonElement.Parse(document.ToJsonString())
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

        private func SelectOptions(options JsonElement) JsonElement {
            let result = JsonObject()
            for name in []string{"systemMessage", "coauthor", "requestedTools"} {
                let field = Member(options, name)
                if field.ValueKind != JsonValueKind.Undefined { result[name] = Node(field) }
            }
            return JsonElement.Parse(result.ToJsonString())
        }

        private func Member(value JsonElement, name string) JsonElement ->
            if value.ValueKind == JsonValueKind.Object && value.TryGetProperty(name, out let member) { member }
            else { default(JsonElement) }

        private func Node(value JsonElement) JsonNode? ->
            if value.ValueKind == JsonValueKind.Undefined { nil } else { JsonNode.Parse(value.GetRawText()) }

        private func Strings(values IEnumerable[string]) JsonArray {
            let result = JsonArray()
            for value in values { result.Insert(result.Count, JsonValue.Create(value)) }
            return result
        }

        private func Model(value ModelIdentity?) JsonObject? {
            if value == nil { return nil }
            let result = JsonObject()
            result["selectionId"] = JsonValue.Create(value.SelectionId)
            result["behaviorId"] = JsonValue.Create(value.BehaviorId)
            result["wireModel"] = JsonValue.Create(value.WireModel)
            result["providerId"] = JsonValue.Create(value.Provider?.Id)
            result["providerKind"] = JsonValue.Create(value.Provider?.Kind.ToString())
            return result
        }
    }
}
