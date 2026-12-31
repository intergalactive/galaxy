package Galaxy.Runtime.Core

import Galaxy.Base.Strings
import Galaxy.Runtime.Core.Prompts
import System
import System.Collections.Generic
import System.Globalization
import System.Linq
import System.Text

internal shared class ShellToolMarkers {
    internal func Seconds(value float64) string -> value.ToString("R", CultureInfo.InvariantCulture)
    internal func Number(value int64) string -> value.ToString(CultureInfo.InvariantCulture)
    internal func Mode(value ShellMode) string -> if value == ShellMode.Async { "async" } else { "sync" }

    internal func WithOutput(output string, marker string) string {
        var first = 0
        var last = output.Length - 1
        while first <= last && Char.IsWhiteSpace(output[first]) { first++ }
        if first > last { return marker }
        while last > first && Char.IsWhiteSpace(output[last]) { last-- }
        let line = output.LastIndexOf('\n', first) + 1
        let next = output.IndexOf('\n', last)
        var end = if next < 0 { output.Length } else { next }
        if end > last + 1 && output[end - 1] == '\r' { end-- }
        return output.Substring(line, end - line) + "\n" + marker
    }

    internal func Completed(id string, code int32) string ->
        ModelVisibleTags.ShellExitMarker("$id completed with exit code ${Number(code)}")

    internal func Running(id string, seconds float64, output string, notify bool, family string) string {
        let empty = string.IsNullOrWhiteSpace(output)
        let stop = StringSlot("stop tool", "stop_" + family)
        let hint = if notify {
            InterfaceStrings.Format(if empty { StringKeys.S08_017 } else { StringKeys.S08_018 }, []StringSlot{stop})
        } else {
            InterfaceStrings.Format(if empty { StringKeys.S08_019 } else { StringKeys.S08_020 },
                []StringSlot{StringSlot("read tool", "read_" + family), stop})
        }
        return WithOutput(output, ModelVisibleTags.ShellCommandMarker(
            "with shellId: $id is still running after ${Seconds(seconds)} seconds. $hint"))
    }

    internal func Started(id string, detached bool = false, notify bool = false) string {
        if !detached { return ModelVisibleTags.ShellCommandMarker("started in background with shellId: $id") }
        let suffix = if notify { "." + InterfaceStrings.Format(StringKeys.S08_021) } else { "" }
        return ModelVisibleTags.ShellCommandMarker("started in detached background with shellId: $id$suffix")
    }

    internal func Promoted(id string, notify bool) string {
        let marker = InterfaceStrings.Format(StringKeys.S08_022, []StringSlot{StringSlot("N", id)})
        if !notify { return marker }
        let end = marker.IndexOf(". ", ModelVisibleTags.ShellCommandPrefix.Length + " with shellId: ".Length + id.Length,
            StringComparison.Ordinal)
        return marker.Insert(end + 1, InterfaceStrings.Format(StringKeys.S08_021))
    }

    internal func Ended(id string, known bool, state ShellExecutionState?, reason ShellShutdownKind?, family string) string {
        let slot = StringSlot("id", id)
        if !known { return InterfaceStrings.Format(StringKeys.S08_031, []StringSlot{slot}) }
        if reason == ShellShutdownKind.Stopped {
            return InterfaceStrings.Format(StringKeys.S08_024, []StringSlot{slot, StringSlot("stop tool", "stop_" + family)})
        }
        if reason == ShellShutdownKind.AutoCleanup { return InterfaceStrings.Format(StringKeys.S08_029, []StringSlot{slot}) }
        if reason == ShellShutdownKind.Error {
            return if let code = state?.ExitCode {
                InterfaceStrings.Format(StringKeys.S08_025, []StringSlot{slot, StringSlot("code", Number(code))})
            } else { InterfaceStrings.Format(StringKeys.S08_026, []StringSlot{slot}) }
        }
        if reason == ShellShutdownKind.Completed || state?.Status == ShellStatus.Completed {
            return if let code = state?.ExitCode {
                InterfaceStrings.Format(StringKeys.S08_027, []StringSlot{slot, StringSlot("code", Number(code))})
            } else { InterfaceStrings.Format(StringKeys.S08_028, []StringSlot{slot}) }
        }
        return InterfaceStrings.Format(StringKeys.S08_030, []StringSlot{slot})
    }

    internal func ReadIntention(delay float64) string? ->
        if delay > 0 {
            InterfaceStrings.Format(StringKeys.SX_029,
                []StringSlot{StringSlot("seconds", Seconds(delay)), StringSlot("s", if delay == 1 { "" } else { "s" })})
        } else { nil }

    internal func List(entries IEnumerable[ShellListEntry], now DateTimeOffset) string {
        let text = StringBuilder()
        for entry in entries.OrderBy(item -> item.State?.Status != ShellStatus.Running).ThenBy(item -> item.CreatedAt) {
            let state = entry.State
            let code = if let exit = state?.ExitCode { Number(exit) } else { "undefined" }
            let current = state?.Status ?? ShellStatus.Completed
            let status = if current == ShellStatus.Running { "running" }
                else if current == ShellStatus.Cancelled { "cancelled" }
                else { "completed (exit code: $code)" }
            let pid = if let process = state?.Pid { Number(process) } else { "unknown" }
            let elapsed = Number(int64(Math.Max(0, Math.Floor((now - entry.CreatedAt).TotalSeconds))))
            let command = entry.Command?.Replace("\r", "\\r").Replace("\n", "\\n") ?? ModelVisibleTags.NoCurrentShellCommand
            let unread = if entry.Unread { "yes" } else { "no" }
            if text.Length == 0 { let _ = text.Append("Active shell sessions:") }
            let _ = text.Append("\n  shellId: ${entry.ShellId}, pid: $pid, mode: ${Mode(entry.Mode)}, status: $status, " +
                "elapsed: ${elapsed}s, commands: ${Number(entry.CommandCount)}, unread output: $unread\n    current command: $command")
        }
        return if text.Length == 0 { ModelVisibleTags.NoShellSessions } else { text.ToString() }
    }
}
