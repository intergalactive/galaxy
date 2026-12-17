package Galaxy.StringCatalog.Tests

import Galaxy.Base.Strings
import System
import Xunit

public class FormatterTests {
    @Fact
    public func ReadinessAliasesShareResource() {
        Assert.Same(InterfaceStrings.Resolve(StringKeys.S01_001), InterfaceStrings.Resolve("S02-007"))
        let slots = []StringSlot{StringSlot("port", "8000")}
        Assert.Equal("Runtime listening on port 8000", InterfaceStrings.Format("S02-007", slots))
    }

    @Fact
    public func InterruptionAliasesShareResource() {
        Assert.Same(InterfaceStrings.Resolve("S03-001"), InterfaceStrings.Resolve(StringKeys.S18_019))
        Assert.Equal("The execution of this tool, or a previous tool was interrupted.", InterfaceStrings.Format("S03-001"))
    }

    @Fact
    public func LoginHasThreeLinesAndOpaqueSlotValues() {
        let result = InterfaceStrings.Format("S14-018", []StringSlot{
            StringSlot("verificationUri", "example.test/<userCode>"),
            StringSlot("m:ss", "2:15"),
            StringSlot("userCode", "abcd")
        })
        Assert.Equal("Opening your browser to sign in to GitHub Copilot. Enter this code at example.test/<userCode>:\n" +
            "abcd\nThe code expires in 2:15.", result)
    }

    @Fact
    public func PreviewFollowsBlankLine() {
        let result = InterfaceStrings.Format("S18-027", []StringSlot{
            StringSlot("Kind", "Output"), StringSlot("kind", "output"), StringSlot("size", "4 KB"),
            StringSlot("path", "result.txt"), StringSlot("grep tool name", "grep"),
            StringSlot("n", "3"), StringSlot("preview", "abc")
        })
        Assert.Equal("Output too large to read at once (4 KB). Saved to: result.txt\n" +
            "Use grep (search), head/tail (beginning or end), view with view_range (selected sections), " +
            "or jq (JSON) to inspect only parts of the saved output\n\nPreview (first 3 chars):\nabc", result)
    }

    @Fact
    public func SharedWaitingInstructionIsStable() {
        Assert.Equal("Tell the user you're waiting and end this turn without further tool calls. " +
            "A completion notification starts a new turn, so avoid polling or duplicating the agent's work.",
            InterfaceStrings.Format("S18-035"))
    }

    @Fact
    public func MissingExtraAndDuplicateSlotsFail() {
        let _ = Assert.Throws[ArgumentException](() -> InterfaceStrings.Format("S01-001"))
        let port = StringSlot("port", "80")
        let _ = Assert.Throws[ArgumentException](() -> InterfaceStrings.Format("S01-001",
            []StringSlot{port, StringSlot("other", "x")}))
        let _ = Assert.Throws[ArgumentException](() -> InterfaceStrings.Format("S01-001", []StringSlot{port, port}))
    }

    @Theory
    @InlineData("system_reminder")
    @InlineData("skill-context")
    @InlineData("tools")
    @InlineData("memories")
    @InlineData("github_tree_comparisons")
    @InlineData("name")
    @InlineData("server")
    @InlineData("location")
    public func TagNamesCannotBecomeSlots(name string) {
        let _ = Assert.Throws[ArgumentException](() -> StringSlot(name, "example"))
        let _ = Assert.Throws[ArgumentException](() -> StringEntry("S01-999", "Hello <$name>"))
    }
}
