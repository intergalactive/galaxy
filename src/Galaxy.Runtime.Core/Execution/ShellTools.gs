package Galaxy.Runtime.Core

import Galaxy.Base.Strings
import Galaxy.Base.Tools
import Galaxy.Runtime.Core.Prompts
import Galaxy.Shared
import System
import System.Collections.Generic
import System.Diagnostics
import System.Linq
import System.Text.Json
import System.Text.Json.Nodes
import System.Threading
import System.Threading.Tasks

internal data class ShellToolPermission(Command string, Intention string, ToolCallId string) {
    internal prop Kind string -> "shell"
}

internal sealed class ShellTools(manager ShellManager, cwd Func[string?], clock TimeProvider, kind ShellKind,
                                authorize Func[ShellToolPermission, TurnToolEffect?]? = nil) {
    private const MaxInitialWaitSeconds int32 = 600
    private let family string = BuiltinToolPlan.ShellName(kind == ShellKind.PowerShell)

    internal async func InvokeAsync(call TurnToolCall, agentId string?, token CancellationToken) Task[TurnToolEffect] {
        token.ThrowIfCancellationRequested()
        let name = call.Name ?? ""
        if !Handles(name, family) { return Invalid("tool name") }
        var args JsonElement
        try {
            args = ToolArgumentJson.Parse(call.Input)
            if call.Custom || args.ValueKind != JsonValueKind.Object { return Invalid("arguments") }
            args = ToolArgumentJson.Normalize(name, args)
        } catch (JsonException) { return Invalid("arguments") }
        if name == family { return await RunAsync(call.Id, args, agentId, token).ConfigureAwait(false) }
        if name == "list_" + family { return TurnToolEffect(ActiveList(), TurnToolResult.Success) }
        guard let id = Text(args, "shellId") else { return Invalid("shellId") }
        return if name == "read_" + family { await ReadAsync(id, args, token).ConfigureAwait(false) }
            else { await StopAsync(id).ConfigureAwait(false) }
    }

    private async func RunAsync(callId string, args JsonElement, agentId string?, token CancellationToken) Task[TurnToolEffect] {
        let command = Text(args, "command")
        if string.IsNullOrEmpty(command) && Field(args, "command").ValueKind is (JsonValueKind.Undefined or JsonValueKind.String) {
            return Failure(InterfaceStrings.Format(StringKeys.S08_015), "invalid_input")
        }
        if command == nil || command.Contains('\0') { return Invalid("command") }
        let description = Text(args, "description")
        if description == nil { return Invalid("description") }
        let id = Text(args, "shellId")
        if id == nil && Has(args, "shellId") { return Invalid("shellId") }
        let modeText = if Has(args, "mode") { Text(args, "mode") } else { "sync" }
        if modeText is not ("sync" or "async") { return Invalid("mode") }
        let mode = if modeText == "async" { ShellMode.Async } else { ShellMode.Sync }
        Tag("galaxy.shell.mode", modeText)
        Tag("galaxy.shell.sandboxed", false)
        if !Flag(args, "detach", out let detach) { return Invalid("detach") }
        if !Flag(args, "pty", out let pty) { return Invalid("pty") }
        if pty && (mode == ShellMode.Sync || detach) {
            return Failure(InterfaceStrings.Format(StringKeys.S08_111), "invalid_input")
        }
        let (initialWait, waitError) = InitialWait(Field(args, "initial_wait"))
        if waitError != nil { return Failure(waitError, "invalid_input") }
        if pty { return Invalid("pty") }
        if detach && mode == ShellMode.Async { return Failure("Detached shell execution is not available.", "unsupported") }
        if !ShellKillGuard.Allows(command, kind) { return Failure(ShellDiagnosticStrings.UnsafeKill, "kill_guard") }
        let request = ShellToolPermission(command, NormalizeDescription(description), callId)
        guard let gate = authorize else {
            Tag("galaxy.shell.error_category", "permission")
            return TurnToolEffect(InterfaceStrings.Format("S09-003"), TurnToolResult.Denied)
        }
        if let denial = gate(request) {
            Tag("galaxy.shell.error_category", "permission")
            return denial
        }
        guard let directory = cwd() else { return Failure("No working directory is available for shell execution.", "cwd") }
        var run ShellRunResult
        try {
            run = await manager.RunCommandAsync(command, directory, Array.Empty[KeyValuePair[string, string]](),
                TimeSpan.FromSeconds(initialWait), token, id, mode, request.Intention, toolCallId: callId,
                agentId: agentId, shapeErrors: true).ConfigureAwait(false)
        } catch (ShellBusyException) {
            return Failure(ModelVisibleTags.ShellCommandMarker("with shellId: $id is already running, " +
                "wait for output with read_$family, stop it with stop_$family tool"), "busy", id)
        }
        guard let execution = run.Execution else {
            return Failure(run.RetryMessage ?? InterfaceStrings.Format(StringKeys.S08_164), "reconfigured", id)
        }
        let shellId = execution.ShellId
        if run.Outcome == ShellWaitOutcome.Background {
            if mode == ShellMode.Async { return Result(ShellToolMarkers.Started(shellId), TurnToolResult.Success, shellId) }
            let text = if run.WaitExpired {
                ShellToolMarkers.Running(shellId, initialWait, execution.Output.Acknowledge(), !run.Poll, family)
            } else { ShellToolMarkers.Promoted(shellId, !run.Poll) }
            return Result(text, TurnToolResult.Success, shellId)
        }
        return Finished(shellId, execution.State, execution.Output.Output, execution.Cwd, execution.Output.Truncated)
    }

    private async func ReadAsync(id string, args JsonElement, token CancellationToken) Task[TurnToolEffect] {
        let wait = Field(args, "delay")
        if wait.ValueKind != JsonValueKind.Number || !wait.TryGetDouble(out let delay) ||
           !Double.IsFinite(delay) || delay < 0 || delay > (uint32.MaxValue - 1.0) / 1000.0 { return Invalid("delay") }
        let until = Text(args, "until")
        if until == nil && Has(args, "until") { return Invalid("until") }
        var read ShellReadResult?
        try {
            read = await manager.ReadAsync(id, TimeSpan.FromSeconds(delay), until, token, tool: true).ConfigureAwait(false)
        } catch (error StructuredRequestException) {
            return Failure(error.Message, "invalid_input", id)
        }
        if read == nil || read.Ended { return Ended(id, read != nil, read?.State, read?.Reason) }
        if read.State.Status != ShellStatus.Running {
            return Finished(id, read.State, read.Output, read.Cwd, read.Truncated)
        }
        let text = if read.Matched {
            ShellToolMarkers.WithOutput(read.Output, ModelVisibleTags.ShellCommandMarker("with shellId: $id is still running; " +
                "a line matched the until pattern after ${ShellToolMarkers.Seconds(read.Elapsed.TotalSeconds)} seconds"))
        } else {
            ShellToolMarkers.Running(id, Math.Min(delay, read.Elapsed.TotalSeconds), read.Output, manager.HasNotifications, family)
        }
        return Result(text, TurnToolResult.Success, id)
    }

    private async func StopAsync(id string) Task[TurnToolEffect] {
        let entry = Find(id)
        if let execution = entry?.ExecutionId {
            try {
                if await manager.StopAsync(id, execution).ConfigureAwait(false) {
                    return Result(ModelVisibleTags.ShellCommandMarker("with id: $id stopped"), TurnToolResult.Success, id)
                }
            } catch (Exception) when entry?.State?.CleanupError != nil || Find(id)?.State?.CleanupError != nil {
                return Failure(ModelVisibleTags.ShellExitMarker("$id exited with error: process cleanup could not be confirmed"),
                    "execution", id)
            }
        }
        if let current = Find(id) {
            if current.ExecutionId == entry?.ExecutionId && current.Reason == ShellShutdownKind.Stopped {
                return Result(ModelVisibleTags.ShellCommandMarker("with id: $id had already stopped"), TurnToolResult.Success, id)
            }
            return Ended(id, true, current.State, current.Reason)
        }
        return Ended(id, false, nil, nil)
    }

    private func Find(id string) ShellListEntry? -> manager.List().FirstOrDefault(entry -> entry.ShellId == id)
    private func ActiveList() string -> ShellToolMarkers.List(manager.List(), clock.GetUtcNow())

    private func Ended(id string, known bool, state ShellExecutionState?, reason ShellShutdownKind?) TurnToolEffect ->
        Failure(ShellToolMarkers.Ended(id, known, state, reason, family) + "\n" + ActiveList(),
            if known { "ended" } else { "not_found" }, id)

    shared {
        internal func Handles(name string, family string) bool ->
            name == family || name == "read_" + family || name == "stop_" + family || name == "list_" + family

        internal func Intention(name string, args JsonElement) string? {
            if args.ValueKind != JsonValueKind.Object { return nil }
            if name is ("bash" or "powershell") {
                if let description = Text(args, "description") { return NormalizeDescription(description) }
            }
            if name is ("read_bash" or "read_powershell") {
                let wait = Field(args, "delay")
                if wait.ValueKind == JsonValueKind.Number && wait.TryGetDouble(out let delay) && Double.IsFinite(delay) {
                    return ShellToolMarkers.ReadIntention(delay)
                }
            }
            return nil
        }

        internal func InitialWait(value JsonElement) (float64, string?) {
            let baseline = BuiltinToolPlan.DefaultShellWaitSeconds
            if value.ValueKind == JsonValueKind.Undefined { return (baseline, nil) }
            if value.ValueKind != JsonValueKind.Number || !value.TryGetDouble(out let seconds) || !Double.IsFinite(seconds) {
                return (0, ShellOptions.InvalidMessage("initial_wait"))
            }
            if seconds <= 0 {
                return (0, InterfaceStrings.Format(StringKeys.S08_016,
                    []StringSlot{StringSlot("v", ShellToolMarkers.Seconds(seconds)),
                        StringSlot("max", ShellToolMarkers.Number(MaxInitialWaitSeconds))}))
            }
            return (Math.Clamp(seconds, baseline, MaxInitialWaitSeconds), nil)
        }

        private func NormalizeDescription(text string) string {
            if text.Length <= 100 { return text }
            return text.Substring(0, if Char.IsSurrogatePair(text, 99) { 99 } else { 100 })
        }

        private func Field(args JsonElement, name string) JsonElement ->
            if args.TryGetProperty(name, out let value) { value } else { default(JsonElement) }

        private func Has(args JsonElement, name string) bool -> Field(args, name).ValueKind != JsonValueKind.Undefined
        private func Text(args JsonElement, name string) string? {
            let value = Field(args, name)
            return if value.ValueKind == JsonValueKind.String { value.GetString() } else { nil }
        }

        private func Flag(args JsonElement, name string, out value bool) bool {
            let field = Field(args, name).ValueKind
            value = field == JsonValueKind.True
            return field is JsonValueKind.Undefined or JsonValueKind.True or JsonValueKind.False
        }

        private func Tag(key string, value object) {
            if let activity = Activity.Current {
                if activity.GetTagItem("gen_ai.operation.name") is string operation && operation == "execute_tool" {
                    let _ = activity.SetTag(key, value)
                }
            }
        }

        private func Invalid(option string) TurnToolEffect -> Failure(ShellOptions.InvalidMessage(option), "invalid_input")

        private func Failure(text string, category string, id string? = nil) TurnToolEffect {
            Tag("galaxy.shell.error_category", category)
            return if id == nil { TurnToolEffect(text, TurnToolResult.Failure) } else { Result(text, TurnToolResult.Failure, id) }
        }

        private func Finished(id string, state ShellExecutionState, output string, cwd string?, truncated bool) TurnToolEffect {
            let error = state.CommandError ?? (if state.CleanupError != nil { "process cleanup could not be confirmed" } else { nil })
            let marker = if let code = state.ExitCode { ShellToolMarkers.Completed(id, code) }
                else { ModelVisibleTags.ShellExitMarker("$id exited with error: ${error ?? "no exit code was reported"}") }
            let text = ShellToolMarkers.WithOutput(output, marker)
            let failed = error != nil || state.ExitCode == nil
            if failed { Tag("galaxy.shell.error_category", "execution") }
            let size = Math.Min(output.Length, ShellOutputCapture.TailLength)
            let previewLength = if size < output.Length && size != 0 && Char.IsSurrogatePair(output, size - 1) { size - 1 } else { size }
            let block = JsonObject()
            block["type"] = JsonValue.Create("shell_exit")
            block["shellId"] = JsonValue.Create(id)
            block["exitCode"] = JsonValue.Create(state.ExitCode)
            block["cwd"] = JsonValue.Create(cwd)
            block["outputPreview"] = JsonValue.Create(output.Substring(0, previewLength))
            block["outputTruncated"] = JsonValue.Create(truncated || previewLength < output.Length)
            block["outputFilePath"] = nil
            return Result(text, if failed { TurnToolResult.Failure } else { TurnToolResult.Success }, id, block)
        }

        private func Result(text string, resultType TurnToolResult, id string, block JsonObject? = nil) TurnToolEffect {
            let structured = JsonObject()
            structured["shellId"] = JsonValue.Create(id)
            let answer = JsonObject()
            answer["textResultForLlm"] = JsonValue.Create(text)
            answer["resultType"] = JsonValue.Create(if resultType == TurnToolResult.Success { "success" } else { "failure" })
            answer["structuredContent"] = structured
            if block != nil { answer["contents"] = JsonArray([]JsonNode?{block}) }
            let payload = JsonElement.Parse(answer.ToJsonString(), JsonDocumentOptions{MaxDepth: 4})
            return TurnToolEffect(text, resultType, Answer: payload)
        }
    }
}
