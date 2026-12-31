package Galaxy.Base.Tools

import System.Buffers
import System.Text.Json

internal shared class SearchToolDescriptors {
    private const PathsSchema string = "\"paths\":{\"description\":\"One directory or an array of paths; defaults to the working directory. " +
        "Never pass null or join multiple paths into one string.\",\"anyOf\":[{\"type\":\"string\"},{\"type\":\"array\",\"items\":{\"type\":\"string\"}}]}"

    private let grepSchema JsonElement = Schema(
        "\"pattern\":" + Property("string", "Regular expression using ripgrep syntax.") + "," + PathsSchema + "," +
        "\"output_mode\":{\"type\":\"string\",\"enum\":[\"files_with_matches\",\"content\",\"count\"],\"default\":\"files_with_matches\"," +
        "\"description\":\"Choose matching file paths, matching content, or counts per file. Line numbers and context require content mode.\"}," +
        "\"glob\":" + Property("string", "Filter files by glob, for example `*.gs` or `*.{ts,tsx}`.") + "," +
        "\"type\":" + Property("string", "Ripgrep file type, such as `py`, `js`, `ts`, `rust`, or `json`. `tsx` becomes `ts`; `jsx`, `mjs`, and `cjs` become `js`.") + "," +
        "\"-i\":" + Property("boolean", "Match without regard to case.") + "," +
        "\"-A\":" + Nonnegative("Lines after each match; requires content mode.") + "," +
        "\"-B\":" + Nonnegative("Lines before each match; requires content mode.") + "," +
        "\"-C\":" + Nonnegative("Lines on each side; overrides `-A` and `-B` and requires content mode.") + "," +
        "\"-n\":" + Property("boolean", "Show line numbers; requires content mode.") + "," +
        "\"head_limit\":" + Nonnegative("Return the first N results (per file in content mode).") + "," +
        "\"multiline\":" + Property("boolean", "Allow matches across lines; defaults to false."))

    internal func Grep(name string, credentialGuard bool) BuiltinToolDefinition {
        let instructions = "Ripgrep notes:\n" +
            "- Always escape literal braces, for example `interface\\{\\}`.\n" +
            "- Matches are single-line unless you set `multiline: true`.\n" +
            "- Choose `output_mode` deliberately; `files_with_matches` is the default."
        return BuiltinToolDefinition(name, "Fast, precise file content search with ripgrep.",
            InputSchema: grepSchema, Instructions: instructions + (if credentialGuard {
                "\n- Credential files such as `.env` are skipped unless named in `paths`, which asks the user first."
            } else { "" }))
    }

    internal let Glob BuiltinToolDefinition = BuiltinToolDefinition("glob", "Quickly find files by a glob pattern.",
        InputSchema: Schema("\"pattern\":" + Property("string",
            "File glob, for example `**/*.gs`, `src/**/*.json`, or `**/*.{ts,tsx}`.") + "," + PathsSchema))

    private func Schema(properties string) JsonElement ->
        JsonElement.Parse("{\"type\":\"object\",\"properties\":{" + properties + "},\"required\":[\"pattern\"]}",
            JsonDocumentOptions{MaxDepth: 8})

    private func Property(type string, description string, nonnegative bool = false) string {
        let buffer = ArrayBufferWriter[uint8]()
        using let writer = Utf8JsonWriter(buffer)
        writer.WriteStartObject()
        writer.WriteString("type", type)
        writer.WriteString("description", description)
        if nonnegative { writer.WriteNumber("minimum", 0) }
        writer.WriteEndObject()
        writer.Flush()
        return JsonElement.Parse(buffer.WrittenSpan, JsonDocumentOptions{MaxDepth: 8}).GetRawText()
    }

    private func Nonnegative(description string) string -> Property("number", description, true)
}
