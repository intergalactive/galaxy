package Galaxy.StringCatalog.Tests

import Galaxy.Base.Strings
import System
import Xunit

public class FormatterTests {
    @Fact
    @Trait("CiScope", "PrPortable")
    public func ReadinessAliasesShareResource() {
        Assert.Same(InterfaceStrings.Resolve(StringKeys.S01_001), InterfaceStrings.Resolve("S02-007"))
        let slots = []StringSlot{StringSlot("port", "8000")}
        Assert.Equal("Runtime listening on port 8000", InterfaceStrings.Format(StringKeys.S01_001, slots))
        Assert.Equal("Runtime listening on port 8000", InterfaceStrings.Format("S02-007", slots))
    }

    @Fact
    @Trait("CiScope", "PrPortable")
    public func InterruptionAliasesShareResource() {
        Assert.Same(InterfaceStrings.Resolve("S03-001"), InterfaceStrings.Resolve(StringKeys.S18_019))
        Assert.Equal("The execution of this tool, or a previous tool was interrupted.", InterfaceStrings.Format(StringKeys.S18_019))
        Assert.Equal("The execution of this tool, or a previous tool was interrupted.", InterfaceStrings.Format("S03-001"))
    }

    @Fact
    @Trait("CiScope", "PrPortable")
    public func VariantSlotsAreIndependent() {
        Assert.Equal("Native runtime file logging is unavailable in this build", InterfaceStrings.Format("S01-027", 1))
        let slots = []StringSlot{StringSlot("error", "disk full")}
        Assert.Equal("Native runtime process file logging disabled: disk full", InterfaceStrings.Format("S01-027", 2, slots))
        Assert.Equal("Failed to flush native runtime process log: disk full", InterfaceStrings.Format("S01-027", 3, slots))
        let _ = Assert.Throws[ArgumentException](() -> InterfaceStrings.Format("S01-027", 1, slots))
        let _ = Assert.Throws[ArgumentException](() -> InterfaceStrings.Format("S01-027", 3))
    }

    @Fact
    @Trait("CiScope", "PrPortable")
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
    @Trait("CiScope", "PrPortable")
    public func DeferredToolPipelineRowsFormatExactly() {
        let name = StringSlot("name value", "view")
        Assert.Equal("This tool is not applicable in the current mode. Continue working.", InterfaceStrings.Format("S08-002"))
        Assert.Equal("Memory mutation tools are only available to the root agent.", InterfaceStrings.Format("S08-003"))
        Assert.Equal("Tool result withheld: post-tool processing failed before the result could be finalized.",
            InterfaceStrings.Format("S08-004"))
        Assert.Equal("Tool 'view' must be called directly, outside run_program.", InterfaceStrings.Format("S08-005", []StringSlot{name}))
        Assert.Equal("Note: tool 'rg' is not available, so this call ran as 'grep'. Use 'grep' for later searches.",
            InterfaceStrings.Format("S08-006", []StringSlot{StringSlot("from", "rg"), StringSlot("to", "grep")}))
        let repair = InterfaceStrings.Format("S08-007") + InterfaceStrings.Format("S08-007", 1, []StringSlot{
            StringSlot("arg", "paths"), StringSlot("how", InterfaceStrings.Format("S08-007", 2))
        }) + InterfaceStrings.Format("S08-007", 7)
        Assert.Equal("Note: this tool call was repaired before it ran. Argument 'paths' was sent as a string and was parsed as a JSON array." +
            " Use the exact tool names and argument types from the tool schemas.", repair)
        Assert.Equal("External tool 'view' is no longer available", InterfaceStrings.Format("S08-008", []StringSlot{name}))
        Assert.Equal("External tool request was cancelled", InterfaceStrings.Format("S08-009"))
        Assert.Same(InterfaceStrings.Resolve(StringKeys.S03_004), InterfaceStrings.Resolve("S08-010"))
        Assert.Equal("Extension disconnected before responding to tool call", InterfaceStrings.Format("S08-011"))
        Assert.Equal("Ignored verifier entry view from settings.json: bad rule", InterfaceStrings.Format("S08-109",
            []StringSlot{name, StringSlot("source", "settings.json"), StringSlot("reason", "bad rule")}))
        Assert.Equal("Verifier entry view did not run: deny matches its command.", InterfaceStrings.Format("S08-110",
            []StringSlot{name, StringSlot("rule", "deny")}))
    }

    @Fact
    @Trait("CiScope", "PrPortable")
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
    @Trait("CiScope", "PrPortable")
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
    @Trait("CiScope", "PrPortable")
    public func OnlyDeclaredSlotsAreSubstituted() {
        let entry = StringEntry("S18-999", "<error code='io'>Could not read <path>: <reason>; see <x><note/></error>", "",
            []SlotBinding{SlotBinding("path", "path"), SlotBinding("reason", "detail")})
        Assert.Equal("<error code='io'>Could not read file.txt: disk full; see <x><note/></error>", entry.Format(0,
            []StringSlot{StringSlot("path", "file.txt"), StringSlot("detail", "disk full")}))
        let _ = Assert.Throws[ArgumentException](() -> entry.Format(0,
            []StringSlot{StringSlot("path", "file.txt"), StringSlot("detail", "disk full"), StringSlot("x", "unused")}))
    }

    @Fact
    @Trait("CiScope", "PrPortable")
    public func LineAliasesKeepOnlyTheirDeclaredSlots() {
        let entry = StringEntry("S18-999", "<error>\nbody <path>\n</error>\nOutside: <reason>", "",
            []SlotBinding{SlotBinding("path", "path"), SlotBinding("reason", "reason")})
        let opener = entry.SelectLine("S08-998", 1)
        Assert.Equal("<error>", opener.Format(0, Array.Empty[StringSlot]()))
        let bodySlot = entry.SelectLine("S08-999", 4)
        Assert.Equal("Outside: disk full", bodySlot.Format(0, []StringSlot{StringSlot("reason", "disk full")}))
    }

    @Fact
    @Trait("CiScope", "PrPortable")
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
    @Trait("CiScope", "PrPortable")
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
    @Trait("CiScope", "PrPortable")
    public func SharedWaitingInstructionIsStable() {
        Assert.Equal("Tell the user you're waiting and end this turn without further tool calls. " +
            "A completion notification starts a new turn, so avoid polling or duplicating the agent's work.",
            InterfaceStrings.Format("S18-035"))
    }

    @Fact
    @Trait("CiScope", "PrPortable")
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
    @Trait("CiScope", "PrPortable")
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
    @Trait("CiScope", "PrPortable")
    public func TagNamesCannotBecomeSlots(name string) {
        let _ = Assert.Throws[ArgumentException](() -> StringSlot(name, "example"))
        let _ = Assert.Throws[ArgumentException](() ->
            StringEntry("S01-999", "Hello <$name>", "", []SlotBinding{SlotBinding(name, name)}))
    }
}
