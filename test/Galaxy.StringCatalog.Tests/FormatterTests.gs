package Galaxy.StringCatalog.Tests

import Galaxy.Base.Strings
import System
import Xunit

public class FormatterTests {
    @Fact
    public func ReadinessAliasesShareResource() {
        Assert.Same(InterfaceStrings.Resolve(StringKeys.S01_001), InterfaceStrings.Resolve("S02-007"))
        let slots = []StringSlot{StringSlot("port", "8000")}
        Assert.Equal("Runtime listening on port 8000", InterfaceStrings.Format(StringKeys.S01_001, slots))
        Assert.Equal("Runtime listening on port 8000", InterfaceStrings.Format("S02-007", slots))
    }

    @Fact
    public func InterruptionAliasesShareResource() {
        Assert.Same(InterfaceStrings.Resolve("S03-001"), InterfaceStrings.Resolve(StringKeys.S18_019))
        Assert.Equal("The execution of this tool, or a previous tool was interrupted.", InterfaceStrings.Format(StringKeys.S18_019))
        Assert.Equal("The execution of this tool, or a previous tool was interrupted.", InterfaceStrings.Format("S03-001"))
    }

    @Fact
    public func VariantSlotsAreIndependent() {
        Assert.Equal("Native runtime file logging is unavailable in this build", InterfaceStrings.Format("S01-027", 1))
        let slots = []StringSlot{StringSlot("error", "disk full")}
        Assert.Equal("Native runtime process file logging disabled: disk full", InterfaceStrings.Format("S01-027", 2, slots))
        Assert.Equal("Failed to flush native runtime process log: disk full", InterfaceStrings.Format("S01-027", 3, slots))
        let _ = Assert.Throws[ArgumentException](() -> InterfaceStrings.Format("S01-027", 1, slots))
        let _ = Assert.Throws[ArgumentException](() -> InterfaceStrings.Format("S01-027", 3))
    }

    @Fact
    public func LineAliasUsesOnlyItsTargetLineSlots() {
        Assert.Same(InterfaceStrings.Resolve("S18-027"), InterfaceStrings.Resolve("S08-013"))
        let result = InterfaceStrings.Format("S08-013", []StringSlot{
            StringSlot("grep tool name", "grep"), StringSlot("kind", "output")
        })
        Assert.Equal("Use grep (search), head/tail (beginning or end), view with view_range (selected sections), " +
            "or jq (JSON) to inspect only parts of the saved output", result)
        let _ = Assert.Throws[ArgumentException](() -> InterfaceStrings.Format("S08-013"))
    }

    @Fact
    public func OmissionProseIsLiteral() {
        Assert.Equal("<tool result has no content this model can read>", InterfaceStrings.Format("S06-003"))
        Assert.Same(InterfaceStrings.Resolve("S06-004"), InterfaceStrings.Resolve("S18-013"))
        Assert.Equal("<an image attachment was omitted from this request because image input is unavailable for the current model>",
            InterfaceStrings.Format("S18-013"))
        Assert.Equal("<an image attachment was omitted from this request because image input is unavailable for the current model>",
            InterfaceStrings.Format("S06-004"))
        Assert.Equal("[application/pdf omitted: this model cannot receive this document type; select a model that supports it or attach a file path instead]",
            InterfaceStrings.Format(StringKeys.S18_011, []StringSlot{StringSlot("normalized mime type", "application/pdf")}))
        Assert.Equal("[attachment omitted: this file type cannot be sent to the model]",
            InterfaceStrings.Format(StringKeys.S18_012, []StringSlot{StringSlot("normalized mime type", "attachment")}))
    }

    @Fact
    public func XmlWrappersAreNotSlots() {
        Assert.Equal("<error>No more content available.</error>", InterfaceStrings.Format("S08-065"))
        Assert.Equal("<note>Content truncated. Call the fetch tool with a start_index of 40 to get more content.</note>",
            InterfaceStrings.Format("S08-064", []StringSlot{StringSlot("n", "40")}))
        let _ = Assert.Throws[ArgumentException](() -> InterfaceStrings.Format("S08-064"))
        let _ = Assert.Throws[ArgumentException](() -> InterfaceStrings.Format("S08-065", []StringSlot{StringSlot("error", "x")}))
        let wrapper = StringEntry("S18-999", "<system_reminder>\n<agent id>\n</system_reminder>", "",
            []SlotBinding{SlotBinding("agent id", "agent id")})
        Assert.Equal("<system_reminder>\n7\n</system_reminder>", wrapper.Format(0, []StringSlot{StringSlot("agent id", "7")}))
    }

    @Fact
    public func OnlyDeclaredSlotsAreSubstituted() {
        let entry = StringEntry("S18-999", "<error code='io'>Could not read <path>: <reason>; see <x><note/></error>", "",
            []SlotBinding{SlotBinding("path", "path"), SlotBinding("reason", "detail")})
        Assert.Equal("<error code='io'>Could not read file.txt: disk full; see <x><note/></error>", entry.Format(0,
            []StringSlot{StringSlot("path", "file.txt"), StringSlot("detail", "disk full")}))
        let _ = Assert.Throws[ArgumentException](() -> entry.Format(0,
            []StringSlot{StringSlot("path", "file.txt"), StringSlot("detail", "disk full"), StringSlot("x", "unused")}))
    }

    @Fact
    public func LineAliasesKeepOnlyTheirDeclaredSlots() {
        let entry = StringEntry("S18-999", "<error>\nbody <path>\n</error>\nOutside: <reason>", "",
            []SlotBinding{SlotBinding("path", "path"), SlotBinding("reason", "reason")})
        let opener = entry.SelectLine("S08-998", 1)
        Assert.Equal("<error>", opener.Format(0, Array.Empty[StringSlot]()))
        let bodySlot = entry.SelectLine("S08-999", 4)
        Assert.Equal("Outside: disk full", bodySlot.Format(0, []StringSlot{StringSlot("reason", "disk full")}))
    }

    @Fact
    public func LoginHasThreeLinesAndOpaqueSlotValues() {
        let result = InterfaceStrings.Format("S14-018", []StringSlot{
            StringSlot("verificationUri", "example.test/<userCode>"),
            StringSlot("minutesSeconds", "2:15"),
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
    @InlineData("note code='x")
    @InlineData("a·b")
    @InlineData("/error")
    @InlineData("bad=value")
    @InlineData("n>")
    @InlineData("1abc")
    public func SlotSpellingCannotContainMarkupSyntax(stringLikeTag string) {
        let _ = Assert.Throws[ArgumentException](() ->
            StringEntry("S01-999", "<note code='x>y'/>", "", []SlotBinding{SlotBinding(stringLikeTag, "value")}))
        let _ = Assert.Throws[ArgumentException](() -> StringSlot(stringLikeTag, "example"))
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
        let _ = Assert.Throws[ArgumentException](() ->
            StringEntry("S01-999", "Hello <$name>", "", []SlotBinding{SlotBinding(name, name)}))
    }
}
