package Galaxy.Runtime.Core.Agent

import Galaxy.Base.Strings
import Galaxy.Runtime.Core.Events
import Galaxy.Runtime.Core.Prompts
import System
import System.Collections.Generic
import System.Globalization
import System.IO
import System.Text
import System.Text.Json

internal data class UserMessageChangeNotices(WorkingDirectory string? = nil, AdditionalDirectories string? = nil,
    Model string? = nil, Mode string? = nil, GitHub string? = nil)

internal data class UserMessageReminders(Image string? = nil, NativeDocument string? = nil, Plan string? = nil,
    Todo string? = nil, Lsp string? = nil, DynamicInstructions string? = nil, CodeContext string? = nil,
    HookContext string? = nil)

internal shared class UserMessageTemplate {
    private const DefaultSelectionLimit int32 = 500

    internal func Primary(finalPrompt string, attachments JsonElement?, cwd string?, clock TimeProvider,
                          notices UserMessageChangeNotices? = nil, reminders UserMessageReminders? = nil,
                          selectionLimit int32 = DefaultSelectionLimit) string {
        let timestamp = clock.GetLocalNow().ToString("yyyy-MM-dd'T'HH:mm:ss.fffzzz", CultureInfo.InvariantCulture)
        return JoinSlots(Selection(attachments, cwd, selectionLimit), ModelVisibleTags.Wrap(ModelVisibleTags.CurrentDatetime, timestamp),
            RenderNotices(notices), finalPrompt, RenderReminders(reminders))
    }

    // Storage decides whether to persist this text; a notification bypasses the template entirely.
    internal func Steering(finalPrompt string, attachments JsonElement?, cwd string?,
                           selectionLimit int32 = DefaultSelectionLimit) string ->
        JoinSlots(Selection(attachments, cwd, selectionLimit), finalPrompt)

    internal func PrecedingBatch(finalPrompt string, attachments JsonElement?, cwd string?, isFirst bool,
                                hookContext string? = nil, rolloverRecovery string? = nil,
                                selectionLimit int32 = DefaultSelectionLimit) string {
        var prompt = finalPrompt
        if let context = hookContext { prompt += "\n\n" + context }
        if isFirst && rolloverRecovery != nil { prompt += "\n\n" + rolloverRecovery }
        return JoinSlots(Selection(attachments, cwd, selectionLimit), prompt)
    }

    private func RenderNotices(notices UserMessageChangeNotices?) string ->
        if notices == nil { "" }
        else { Combine(notices.WorkingDirectory, notices.AdditionalDirectories, notices.Model, notices.Mode, notices.GitHub) }

    private func RenderReminders(reminders UserMessageReminders?) string {
        if reminders == nil { return "" }
        let blocks = List[string]()
        for body in []string?{reminders.Image, reminders.NativeDocument, reminders.Plan, reminders.Todo,
            reminders.Lsp, reminders.DynamicInstructions, reminders.CodeContext, reminders.HookContext} {
            if body != nil && body.Length != 0 {
                blocks.Add(ModelVisibleTags.Block(ModelVisibleTags.SystemReminder, body))
            }
        }
        return string.Join("\n", blocks)
    }

    private func JoinSlots(slots ...string?) string -> PromptWhitespace.Trim(Combine(slots))

    private func Combine(slots ...string?) string {
        let text = StringBuilder()
        for slot in slots { AppendSlot(text, slot) }
        return text.ToString()
    }

    private func AppendSlot(text StringBuilder, slot string?) {
        if slot != nil && slot.Length != 0 {
            if text.Length != 0 { let _ = text.Append("\n\n") }
            let _ = text.Append(slot)
        }
    }

    private func Selection(attachments JsonElement?, cwd string?, selectionLimit int32) string? {
        if cwd == nil || !Path.IsPathFullyQualified(cwd) || attachments == nil ||
           attachments.Value.ValueKind != JsonValueKind.Array { return nil }

        for attachment in attachments.Value.EnumerateArray() {
            if ProjectionField.Text(attachment, "type") == "selection" {
                return RenderSelection(attachment, cwd, selectionLimit)
            }
        }
        return nil
    }

    private func RenderSelection(attachment JsonElement, cwd string, selectionLimit int32) string? {
        let path = ProjectionField.Text(attachment, "filePath")
        let bounds = ProjectionField.Member(attachment, "selection")
        let start = Line(bounds, "start")
        let end = Line(bounds, "end")
        if string.IsNullOrEmpty(path) || start == nil || end == nil { return nil }
        var displayPath string
        try {
            let full = Path.GetFullPath(path, cwd)
            if OperatingSystem.IsWindows() {
                let relative = Path.GetRelativePath(cwd, full)
                displayPath = if Path.IsPathFullyQualified(relative) { relative } else { relative.Replace('\\', '/') }
            } else {
                displayPath = UnixRelativePath(Path.GetFullPath(cwd), full)
            }
        } catch (ArgumentException) { return nil }
        catch (IOException) { return nil }

        let first = start.Value.ToString(CultureInfo.InvariantCulture)
        let last = end.Value.ToString(CultureInfo.InvariantCulture)
        let lines = if first == last { "line $first" } else { "lines $first-$last" }
        let text = ProjectionField.Text(attachment, "text") ?? ""
        let truncated = text.Length > selectionLimit
        var cut = selectionLimit
        if truncated && cut > 0 && char.IsSurrogatePair(text, cut - 1) { cut-- }
        let snippet = if truncated { text.Substring(0, cut) + "..." } else { text }
        let note = if truncated { "\n" + InterfaceStrings.Format(StringKeys.S18_008) } else { "" }
        return ModelVisibleTags.Block(ModelVisibleTags.IdeSelection, InterfaceStrings.Format(StringKeys.S18_007) +
            "\n${ModelVisibleTags.FileLabel} $displayPath ($lines)\n```\n$snippet\n```$note")
    }

    // Inputs are normalized absolute paths. macOS volumes can distinguish component case.
    internal func UnixRelativePath(cwd string, path string) string {
        let source = cwd.Split('/', StringSplitOptions.RemoveEmptyEntries)
        let target = path.Split('/', StringSplitOptions.RemoveEmptyEntries)
        var common = 0
        while common < source.Length && common < target.Length &&
            string.Equals(source[common], target[common], StringComparison.Ordinal) { common++ }

        if common == source.Length && common == target.Length { return "." }
        let relative = List[string]()
        for i in common ... source.Length { relative.Add("..") }
        for i in common ... target.Length { relative.Add(target[i]) }
        return string.Join("/", relative) + (if common < target.Length && path.EndsWith('/') { "/" } else { "" })
    }

    private func Line(bounds JsonElement, name string) uint64? {
        let value = ProjectionField.Member(ProjectionField.Member(bounds, name), "line")
        if value.ValueKind == JsonValueKind.Number && value.TryGetInt64(out let line) && line >= 0 {
            return uint64(line) + 1
        }
        return nil
    }
}
