<!-- Test data for the tag-index lint: the 19 §2 message-level normalization table, copied
     verbatim. Its user-message `removed` rows are the direct replay removal set. -->

### 2. Message-level normalizations

The `removed` rows for user messages below define the direct removal set for 18 §12. Removing a
`<system_reminder>` removes its contents once. Do not strip standalone `<code_context>` or
`<context_window>` blocks, or count nested blocks separately in the `injected` stamp (16 §12.5.4).

| Applies to | What is replaced or removed | Result |
| --- | --- | --- |
| Every system-role message | Entire content | `${system}`. Only the number and position of system messages count. |
| User message given as content parts | Text parts are each normalized and then joined with a newline; image parts become a marker | `[image]` for each image part |
| User message, anywhere | `<current_datetime>…</current_datetime>` blocks | removed |
| User message, anywhere | `<reminder>…</reminder>` blocks | removed |
| User message, anywhere | `<system_reminder>…</system_reminder>` blocks, including the sandbox-guidance block (`<system_reminder>` wrapping `<environment_limitations>`) | removed |
| User message, anywhere | `<agent_instructions>…</agent_instructions>` blocks | removed |
| User message, anywhere | `<mode_changed_notice>…</mode_changed_notice>` blocks | removed |
| User message, anywhere | `<github_status>…</github_status>` blocks (18 §5.3.15), which reflect live GitHub state | removed |
| User message, start | Leading `[[PLAN]]` marker and the whitespace after it | removed |
| User message | `<memories>` block (07 §11.6) | Memory lines compared exactly; the memory ids in `system.message` metadata are ignored |
| Compaction summary message | The `__galaxyNativeCompaction` payload of a native compaction (18 §9.4) | Compared by its SHA-256 digest; the rest of the summary message exactly |
| User message | Text from the compaction prompt's fixed opening sentence (`Please create a detailed summary of the conversation so far. The history is being compacted`) to the end of the message | `${compaction_prompt}`. A compaction prompt that does not begin with this sentence is compared literally. |
| User message | Background-agent notification sentence (S11-027, S11-028), with or without its `read_agent` tail (S11-029, S11-030) | The state phrase becomes one of three canonical states, kept distinct: `${agent_completed}` (`has completed successfully`), `${agent_failed}` (`has failed`, also sent for `cancelled`) and `${agent_idle}` (`has finished processing and is now idle`). A recorded notification matches only one of the same state, so an outcome change is caught; the S11-029 and S11-030 tails are compared literally (11 §8.13) |
| User message inside `<skill-context …>` | A YAML front-matter block right after the skill's base-directory line | removed |
| User message inside `<skill-context …>` | The list of additional skill files | sorted |
| MCP-delivered skill context (`<skill-context source="mcp" …>`) | Server ids and content-hash skill names | aliased to stable values; the user prompt after the block is still normalized |
| Any user message | Surrounding whitespace | trimmed. A user message that becomes empty because it held only removed notices is dropped. |
| Tool message whose content is JSON | Success envelope with `resultType: "success"` and `textResultForLlm` | Replaced by the inner text (or by key-sorted JSON when the inner value is not a string). Other JSON is re-serialized with sorted keys. |
| Tool message, not JSON | Surrounding whitespace | trimmed |
| Runs of consecutive tool messages | Order | Sorted by tool-call order, so parallel results may arrive in any order |
| Assistant tool calls | Call ids | `toolcall_0`, `toolcall_1`, … in order of first appearance within the conversation; tool results are re-keyed to match |
| Assistant tool calls | Arguments | Parsed and re-serialized compactly. Key order is kept, so it must match. Empty arguments become `{}`. |
| Assistant messages | Reasoning text (and, for Anthropic Messages, thinking blocks) | ignored |
| Assistant content | — | compared exactly |
