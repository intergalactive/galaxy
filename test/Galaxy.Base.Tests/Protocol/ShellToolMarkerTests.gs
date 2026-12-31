package Galaxy.Base.Tests.Protocol

import Galaxy.Base.Strings
import Galaxy.Runtime.Core
import System
import System.Text.Json
import Xunit

public class ShellToolMarkerTests {
    @Theory
    @InlineData(true, "", "The command is still running but hasn't produced output yet. You will be automatically notified when it ends; if you need it to finish, end your response without any tool calls and wait for that notification, or use stop_bash to stop the command.")
    @InlineData(true, " output", "The command is still running. You will be automatically notified when it ends; if you need it to finish, end your response without any tool calls and wait for that notification. To stop it instead, use stop_bash.")
    @InlineData(false, "", "The command is still running but hasn't produced output yet. Use read_bash to continue waiting, or stop_bash to stop it.")
    @InlineData(false, " output", "The command is still running. Use read_bash to continue waiting for output, or stop_bash to stop it.")
    public func RunningHintsAreExact(notify bool, output string, hint string) {
        let empty = output == ""
        let key = if notify {
            if empty { StringKeys.S08_017 } else { StringKeys.S08_018 }
        } else { if empty { StringKeys.S08_019 } else { StringKeys.S08_020 } }
        let stop = StringSlot("stop tool", "stop_bash")
        let slots = if notify { []StringSlot{stop} } else { []StringSlot{StringSlot("read tool", "read_bash"), stop} }
        Assert.Equal(hint, InterfaceStrings.Format(key, slots))
        let marker = "<command with shellId: test is still running after 2.5 seconds. $hint>"
        Assert.Equal(if empty { marker } else { "$output\n$marker" },
            ShellToolMarkers.Running("test", 2.5, output, notify, "bash"))
    }

    @Theory
    @InlineData(false, "")
    @InlineData(true, " You will be automatically notified when it completes.")
    public func PromotionAndNotificationSuffixAreExact(notify bool, notice string) {
        let prefix = "<command with shellId: test moved to background by the user."
        let tail = " The user has already seen a confirmation in the UI. You **must not** reply to the user about the move or " +
            "make any more tool calls for this command; wait for the user's next instruction.>"
        Assert.Equal(" You will be automatically notified when it completes.", InterfaceStrings.Format(StringKeys.S08_021))
        Assert.Equal(prefix + tail, InterfaceStrings.Format(StringKeys.S08_022, []StringSlot{StringSlot("N", "test")}))
        Assert.Equal(prefix + notice + tail, ShellToolMarkers.Promoted("test", notify))
        let suffix = if notify { "." + notice } else { "" }
        Assert.Equal("<command started in detached background with shellId: test$suffix>",
            ShellToolMarkers.Started("test", detached: true, notify: notify))
    }

    @Theory
    @InlineData(0, "shellId: test was already stopped via stop_powershell.")
    @InlineData(1, "shellId: test exited with code 7.")
    @InlineData(2, "shellId: test exited due to a command error.")
    @InlineData(3, "shellId: test has already completed with exit code 0.")
    @InlineData(4, "shellId: test has already completed.")
    @InlineData(5, "shellId: test was reclaimed and is no longer available.")
    @InlineData(6, "shellId: test is no longer available.")
    @InlineData(7, "shellId: test not found or was never created. Please supply a valid shell ID.")
    public func EndedStatesAreExact(index int32, expected string) {
        let id = StringSlot("id", "test")
        let (key, reason, code, slots) = switch index {
            case 0: (StringKeys.S08_024, ShellShutdownKind.Stopped, nil as int32?, []StringSlot{id, StringSlot("stop tool", "stop_powershell")})
            case 1: (StringKeys.S08_025, ShellShutdownKind.Error, 7 as int32?, []StringSlot{id, StringSlot("code", "7")})
            case 2: (StringKeys.S08_026, ShellShutdownKind.Error, nil as int32?, []StringSlot{id})
            case 3: (StringKeys.S08_027, ShellShutdownKind.Completed, 0 as int32?, []StringSlot{id, StringSlot("code", "0")})
            case 4: (StringKeys.S08_028, ShellShutdownKind.Completed, nil as int32?, []StringSlot{id})
            case 5: (StringKeys.S08_029, ShellShutdownKind.AutoCleanup, nil as int32?, []StringSlot{id})
            case 6: (StringKeys.S08_030, ShellShutdownKind.AutoCleanup, nil as int32?, []StringSlot{id})
            default: (StringKeys.S08_031, ShellShutdownKind.AutoCleanup, nil as int32?, []StringSlot{id})
        }
        Assert.Equal(expected, InterfaceStrings.Format(key, slots))
        Assert.Equal(expected, ShellToolMarkers.Ended("test", index != 7, ShellExecutionState(ShellStatus.Failed, ExitCode: code),
            if index < 6 { reason } else { nil }, "powershell"))
    }

    @Theory
    @InlineData("0", nil)
    @InlineData("1", "Waiting up to 1 second for command output")
    @InlineData("2.5", "Waiting up to 2.5 seconds for command output")
    public func PositiveReadIntentionIsExact(delay string, expected string?) {
        let args = JsonElement.Parse("{\"delay\":$delay}")
        Assert.Equal(expected, ShellTools.Intention("read_bash", args))
        if expected != nil {
            Assert.Equal(expected, InterfaceStrings.Format(StringKeys.SX_029,
                []StringSlot{StringSlot("seconds", delay), StringSlot("s", if delay == "1" { "" } else { "s" })}))
        }
    }

    @Fact
    public func ListUsesRunningFirstThenStartTimeAndExactLines() {
        let now = DateTimeOffset.UnixEpoch.AddSeconds(10.9)
        let entries = []ShellListEntry{
            ShellListEntry("3", 3, ShellExecutionState(ShellStatus.Completed, ExitCode: 0), false,
                DateTimeOffset.UnixEpoch.AddSeconds(2), nil, "third", CommandCount: 1),
            ShellListEntry("2", 2, ShellExecutionState(ShellStatus.Running, Pid: 42), true,
                DateTimeOffset.UnixEpoch.AddSeconds(4), nil, "second", Mode: ShellMode.Async, CommandCount: 2),
            ShellListEntry("1", 1, ShellExecutionState(ShellStatus.Cancelled), false,
                DateTimeOffset.UnixEpoch, nil)}
        Assert.Equal("<no active shell sessions>", ShellToolMarkers.List(Array.Empty[ShellListEntry](), now))
        Assert.Equal("Active shell sessions:\n  shellId: 2, pid: 42, mode: async, status: running, elapsed: 6s, commands: 2, unread output: yes\n" +
            "    current command: second\n  shellId: 1, pid: unknown, mode: sync, status: cancelled, elapsed: 10s, commands: 0, unread output: no\n" +
            "    current command: <no current command>\n  shellId: 3, pid: unknown, mode: sync, status: completed (exit code: 0), " +
            "elapsed: 8s, commands: 1, unread output: no\n    current command: third", ShellToolMarkers.List(entries, now))
    }
}
