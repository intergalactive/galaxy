package Galaxy.Base.Strings

import System
import System.Collections.Generic

public shared class StringKeys {
    public let S01_001 string = "S01-001"
    public prop S18_019 string -> "S18-019"
}

public shared class InterfaceStrings {
    private let entries []StringEntry = []StringEntry{
        StringEntry(StringKeys.S01_001, "Runtime listening on port <port>"),
        StringEntry.Alias("S02-007", StringKeys.S01_001),
        StringEntry.Alias("S03-001", StringKeys.S18_019),
        StringEntry("S14-018", "Opening your browser to sign in to GitHub Copilot. Enter this code at <verificationUri>:\n" +
            "<userCode>\nThe code expires in <m:ss>."),
        StringEntry(StringKeys.S18_019, "The execution of this tool, or a previous tool was interrupted."),
        StringEntry("S18-027", "<Kind> too large to read at once (<size>). Saved to: <path>\n{contract}\n\n" +
            "Preview (first <n> chars):\n<preview>",
            "Use <grep tool name> (search), head/tail (beginning or end), view with view_range (selected sections), " +
            "or jq (JSON) to inspect only parts of the saved <kind>"),
        StringEntry("S18-035", "{contract}",
            "Tell the user you're waiting and end this turn without further tool calls. " +
            "A completion notification starts a new turn, so avoid polling or duplicating the agent's work.")
    }
    private let byId Dictionary[string, StringEntry] = Build()

    public prop Entries IReadOnlyList[StringEntry] -> Array.AsReadOnly[StringEntry](entries)

    private func Build() Dictionary[string, StringEntry] {
        let resources = Dictionary[string, StringEntry](StringComparer.Ordinal)
        for entry in entries {
            if entry.AliasOf == "" {
                resources.Add(entry.Id, entry)
            }
        }
        for entry in entries {
            if entry.AliasOf != "" {
                resources.Add(entry.Id, resources[entry.AliasOf])
            }
        }
        return resources
    }

    public func Resolve(id string) StringEntry -> byId[id]
    public func Format(id string, slots []StringSlot) string -> Resolve(id).Format(slots)
    public func Format(id string) string -> Format(id, Array.Empty[StringSlot]())
}
