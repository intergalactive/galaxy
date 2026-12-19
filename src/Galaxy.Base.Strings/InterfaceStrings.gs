package Galaxy.Base.Strings

import System
import System.Collections.Generic

public shared class StringKeys {
    public let S01_001 string = "S01-001"
    public let S02_008 string = "S02-008"
    public let S02_021 string = "S02-021"
    public let S16_012 string = "S16-012"
    public let S16_021 string = "S16-021"
    public let S16_022 string = "S16-022"
    public prop S18_019 string -> "S18-019"
}

public shared class InterfaceStrings {
    private let entries []StringEntry = []StringEntry{
        StringEntry(StringKeys.S01_001, "Runtime listening on port <port>", "", []SlotBinding{SlotBinding("port", "port")}),
        StringEntry("S01-002", "unsupported argument '<argument>'", "", []SlotBinding{SlotBinding("argument", "argument")}),
        StringEntry("S01-003", "missing value for <flag>", "", []SlotBinding{SlotBinding("flag", "flag")}),
        StringEntry("S01-005", "--stdio cannot be combined with --port"),
        StringEntry("S01-006", "--host requires --port or --ws-port"),
        StringEntry("S01-027", []string{
            "Native runtime process file logging disabled: redaction failed: <error>",
            "Native runtime file logging is unavailable in this build",
            "Native runtime process file logging disabled: <error>",
            "Failed to flush native runtime process log: <error>"
        }, "", []SlotBinding{SlotBinding("error", "error")}),
        StringEntry("S01-033", "--socket cannot be combined with --stdio or --port"),
        StringEntry("S01-034", "--data-dir is required"),
        StringEntry("S01-035", "--data-dir requires an absolute path"),
        StringEntry("S01-036", "data directory '<dir>' does not exist or is not a directory", "", []SlotBinding{SlotBinding("dir", "dir")}),
        StringEntry("S01-037", "unsafe data directory '<dir>': it must be owned by the current user and not accessible to group or others",
            "", []SlotBinding{SlotBinding("dir", "dir")}),
        StringEntry("S01-038", "--config-source requires an absolute path"),
        StringEntry("S01-039", "config source '<dir>' does not exist or is not a directory", "", []SlotBinding{SlotBinding("dir", "dir")}),
        StringEntry("S01-040", "invalid --secret-store '<value>'; expected memory, file, encrypted-file or os-keychain",
            "", []SlotBinding{SlotBinding("value", "value")}),
        StringEntry("S01-047", "invalid --proxy-mode '<value>'; expected environment or ambient", "", []SlotBinding{SlotBinding("value", "value")}),
        StringEntry("S01-048", "--acp cannot be combined with --port or --host"),
        StringEntry("S01-050", "--ws-port cannot be combined with --stdio, --port, --socket, --acp, --daemon or --framing"),
        StringEntry("S01-056", "invalid --framing '<value>'; expected content-length or ndjson", "", []SlotBinding{SlotBinding("value", "value")}),
        StringEntry("S01-057", "--framing cannot be combined with --acp or --ws-port"),
        StringEntry("S01-058", "--daemon cannot be combined with --stdio, --port, --ws-port or --acp"),
        StringEntry("S01-061", "--print-schema takes one of api, session-events, lifecycle-diagnostics or bundle, and no other argument"),
        StringEntry("S01-062", "invalid --offline-allow-host '<value>'; it needs --offline and a host name or IP literal with an optional port",
            "", []SlotBinding{SlotBinding("value", "value")}),
        StringEntry("S01-074", "invalid --log-level '<value>'; expected none, error, warn, info, debug or trace",
            "", []SlotBinding{SlotBinding("value", "value")}),
        StringEntry("S02-003", "Unhandled method <method>", "", []SlotBinding{SlotBinding("method", "method")}),
        StringEntry("S02-004", "Session not found for sessionId: <id>", "", []SlotBinding{SlotBinding("id", "id")}),
        StringEntry.Alias("S02-007", StringKeys.S01_001),
        StringEntry(StringKeys.S02_008, "Unsupported Content-Type '<value>'; expected application/json, application/vscode-jsonrpc; charset=utf-8 or application/msgpack",
            "", []SlotBinding{SlotBinding("value", "value")}),
        StringEntry("S02-014", "OFFLINE"),
        StringEntry("S02-018", "<method> needs a local connection: stdio, the user-only local socket, or the connection that started the runtime.",
            "", []SlotBinding{SlotBinding("method", "method")}),
        StringEntry(StringKeys.S02_021, []string{"Message nesting exceeds 1000 levels", "Message id exceeds 4096 bytes"}),
        StringEntry.Alias("S03-001", StringKeys.S18_019),
        StringEntry.Literal("S06-003", "<tool result has no content this model can read>"),
        StringEntry.Alias("S06-004", "S18-013"),
        StringEntry.Alias("S08-013", "S18-027", 2),
        StringEntry("S08-064", "<note>Content truncated. Call the fetch tool with a start_index of <n> to get more content.</note>",
            "", []SlotBinding{SlotBinding("n", "n")}),
        StringEntry("S08-065", "<error>No more content available.</error>"),
        StringEntry("S14-018", "Opening your browser to sign in to GitHub Copilot. Enter this code at <verificationUri>:\n" +
            "<userCode>\nThe code expires in <m:ss>.", "", []SlotBinding{
                SlotBinding("verificationUri", "verificationUri"), SlotBinding("userCode", "userCode"), SlotBinding("m:ss", "minutesSeconds")
            }),
        StringEntry(StringKeys.S16_012, "Timeout after <n>ms waiting for a response", "", []SlotBinding{SlotBinding("n", "n")}),
        StringEntry(StringKeys.S16_021, "Feature '<feature>' is not available on this runtime", "", []SlotBinding{SlotBinding("feature", "feature")}),
        StringEntry(StringKeys.S16_022, "Experimental surfaces need the client option experimental: <fields>", "", []SlotBinding{SlotBinding("fields", "fields")}),
        StringEntry.Literal("S18-013", "<an image attachment was omitted from this request because image input is unavailable for the current model>"),
        StringEntry(StringKeys.S18_019, "The execution of this tool, or a previous tool was interrupted."),
        StringEntry("S18-027", "<Kind> too large to read at once (<size>). Saved to: <path>\n{contract}\n\n" +
            "Preview (first <n> chars):\n<preview>",
            "Use <grep tool name> (search), head/tail (beginning or end), view with view_range (selected sections), " +
            "or jq (JSON) to inspect only parts of the saved <kind>", []SlotBinding{
                SlotBinding("Kind", "Kind"), SlotBinding("size", "size"), SlotBinding("path", "path"),
                SlotBinding("grep tool name", "grep tool name"), SlotBinding("kind", "kind"),
                SlotBinding("n", "n"), SlotBinding("preview", "preview")
            }),
        StringEntry("S18-035", "{contract}",
            "Tell the user you're waiting and end this turn without further tool calls. " +
            "A completion notification starts a new turn, so avoid polling or duplicating the agent's work."),
        StringEntry("SX-001", "Request <method> failed with message: <msg>", "",
            []SlotBinding{SlotBinding("method", "method"), SlotBinding("msg", "msg")}),
        StringEntry("SX-002", "no live connection <n>", "", []SlotBinding{SlotBinding("n", "n")}),
        StringEntry("SX-004", []string{"Completion wait cancelled", "Revision read cancelled", "Request cancelled"}),
        StringEntry("SX-006", "Missing sessionId in <method> request", "", []SlotBinding{SlotBinding("method", "method")}),
        StringEntry("SX-009", "Request <method> failed unexpectedly without providing any details.", "",
            []SlotBinding{SlotBinding("method", "method")})
    }
    private let lineAliases Dictionary[string, StringEntry] = Dictionary[string, StringEntry](StringComparer.Ordinal)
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
                let target = resources[entry.AliasOf]
                resources.Add(entry.Id, target)
                if entry.AliasLine != 0 {
                    lineAliases.Add(entry.Id, target.SelectLine(entry.Id, entry.AliasLine))
                }
            }
        }
        return resources
    }

    public func Resolve(id string) StringEntry -> byId[id]
    public func Format(id string, variant int32, slots []StringSlot) string ->
        (if lineAliases.TryGetValue(id, out let line) { line } else { Resolve(id) }).Format(variant, slots)
    public func Format(id string, variant int32) string -> Format(id, variant, Array.Empty[StringSlot]())
    public func Format(id string, slots []StringSlot) string -> Format(id, 0, slots)
    public func Format(id string) string -> Format(id, Array.Empty[StringSlot]())
}
