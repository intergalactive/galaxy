<!-- Test data for the tag-index lint: both 18 §12 tables and the identified
     provisional shell marker rows. Update this copy whenever 18 §12 changes. -->

## 12. Tag index

Every tag and marker named in this file. **19 §2 is authoritative** for direct user-message
removals (§1.4). The lint compares only rows marked `(replay)` or `(replay: stripped)` in the
Section column with those rules, including the leading `[[PLAN]]` marker. A row marked
`(replay: inside …)` disappears with its enclosing block, not by a separate matching rule.

| Tag / marker | Where it appears | Condition | Section |
|---|---|---|---|
| `[[PLAN]]` | Start of the prompt slot | Send admitted in plan mode, or `/plan` | §5.3.7 (replay: stripped) |
| `<system_reminder>` | Reminder slot (the plan reminder arrives already wrapped); sandbox guidance; deferred-tool hint and its retirement; budget wrap-up notice; agent-backend runtime blocks and injected `developer` parts | Per block | §5.1, §5.3.9, §5.6, §5.8, §5.14, §11.2 (replay) |
| `<current_datetime>` | Template slot 2 | Every primary message | §5.3.2 (replay) |
| `<reminder>` | User message | Replay input only; no runtime producer required | 19 §2 (replay: stripped) |
| `<model>` | Inside `<model_information>` | Self-closing model identity when `modelId` is set | 07 §4.3.1 |
| `<code_change_instructions>` | System prompt | Code-change instruction section when included | 07 §4.4.1 |
| `<unknown>` (literal value, not a tag) | User shell output `Command:` line | No command was stashed | §4.12 |
| `<ide_selection>` | Template slot 1; steering and batch messages | `selection` attachment | §5.3.1 |
| `<working_directory_changed>` | Template slot 3 | cwd changed | §5.3.3 |
| `<additional_directories_changed>` | Template slot 3 | grants changed | §5.3.4 |
| `<tools_changed_notice>` | Template slot 3 | model switched | §5.2.6 |
| `<mode_changed_notice>` | `developer` message (`mode-state`); template slot 3 as fallback; `user` message from `session.mode_notice_delivered.content` when mid-run instruction-update recording is disabled (§5.2.5) | net mode transition | 07 §5.3 (replay) |
| `<plan_mode>`, `<autopilot_mode>` | Inside the mode notice | entering that mode | 07 §5.3 |
| `<todo_status>` | Reminder slot | todos exist and `sql` offered | §5.3.9 |
| `<lsp_servers>` | Reminder slot | LSP servers tracked | §5.3.10 |
| `<code_context>` | Reminder slot | the code index's task-start pack produced entries | §5.3.14 (replay: inside `<system_reminder>`) |
| `<additional_tool_instructions>` | Dynamic-instructions reminder | MCP instructions retrieved | §5.3.11, §8.4 |
| `<available_skills>` | System prompt `<tools>`; `skill` tool description; dynamic-instructions reminder | skills exist / retrieved | §8.2 |
| `<skill>`, `<name>`, `<description>`, `<location>` | Inside `<available_skills>` | per skill | §8.2 |
| `<untrusted_mcp_metadata>`, `<server>`, `<uri>` | Inside an MCP `<skill>` | MCP skill | §8.2 |
| `<skills_instructions>` | `skill` tool description | always | §8.2 |
| `<skill-context>` | `user` message after tool results | skill invoked | §8.2 |
| `<…-*>` (server name + `-*`, for example `<github-*>`) | System prompt `<tools>`; `<additional_tool_instructions>` | MCP server instructions | §8.4 |
| `<tools>` | System prompt section | always | §8.2, 07 §4.4.5 |
| `<…>` (offered built-in tool name) | System prompt `<tools>` | built-in tool has instructions | [ADR-0226](../../../docs/adr/0226-ripgrep-search-tools.md) |
| `<memories>` | Memory `user` message (or system prompt in system-prompt mode) | memories pending | §5.5 |
| `<environment_limitations>` | Sandbox-guidance message; system prompt | relocated guidance changed | §5.6 |
| `<system_notification>` | Notification `user` message | background completion | §5.7, §7.5 |
| `<context_window>` | Dynamic-instructions reminder | every primary message of a session with the session-memory tools | §5.3.11, §5.11 (replay: inside `<system_reminder>`) |
| `<context_window_reminder>` | `user` message | session-memory window pressure | §5.11 |
| `<context_management>` | System prompt `<tools>` section | all four session-memory tools present | §5.11, 07 §4.4.5 |
| `<session_memory_recovery>` | Dynamic-instructions reminder | after a rollover | §5.11 |
| `<tagged_files>` | Attachment XML | file/directory attachments | §4.5 |
| `<github_references>`, `<github_commits>`, `<github_releases>`, `<github_actions_jobs>`, `<github_repositories>`, `<github_file_diffs>`, `<github_tree_comparisons>`, `<github_urls>`, `<github_files>`, `<github_snippets>` | Attachment XML | GitHub attachments | §4.5 |
| `<extension_context>`, `<payload>`, `<placeholder>` | Attachment XML | extension context | §4.5 |
| `<session_references>`, `<session>` | Attachment XML | session references | §4.5 |
| `<attachment>` | Text part of a user message | inline text blob | §4.7 |
| `<user_shell_command_output>` | `user` message | user ran a shell command | §4.12 |
| `<version_information>`, `<model_information>`, `<environment_context>` | System prompt per-user tail; `<environment_context>` also in subagent prompts | `<environment_context>` in the root prompt only with `enableEnvironmentContext` | §3.1, §7.1 |
| `<executor_system_prompt>` | Advisor request, second message | every consultation | §6.9 |
| `<tool_call>`, `<tool_result>` | Advisor request, executor conversation; agent-backend checkpoint (§11.3) | advisor model served by another provider than the executor's | §6.9, §11.3 |
| `<agent_instructions>` | Root system prompt | selected custom agent | §3.4, §7.1 (replay) |
| `<system_notifications>` | Root system prompt section; removed from general-purpose subagent prompts | notifications supported | §7.1, 07 §4.6 |
| `<unavailable>` (literal value, not a tag) | Subagent `<environment_context>` directory line | snapshot captured but empty | §7.1 |
| `<agent_definition_context>` | Subagent system prompt | agent file has a directory | §7.1 |
| `<custom_instruction>` | Subagent system prompt | agent opts into custom instructions | §7.1 |
| `<subagent_model_preferences>` | System prompt tail; subagent prompts | `task` tool and pinned subagent models | §7.1 |
| `<peer_message>` | `user` message | peer-session message | §7.6 |
| `<user_message>`, `<agent_message>` | Compaction summary message | original instructions exist | §7.6, §9.2 |
| `<summary>` | Compaction summary message | always | §9.2 |
| `<current_state>`, `<plan>`, `<autopilot_objective>`, `<todos>` | Compaction summary message | plan / objective / todos exist | §9.2 |
| `<invoked_skills>` | Compaction summary message | skills invoked | §9.2 |
| `<active_workflows>` | Removed from summarizer output | — | §9.2 |
| `<git_commit_trailer>` | System prompt runtime instructions | session option `coauthor` set | §10.1 |
| `<github_repository>` | System prompt runtime instructions | GitHub layer active, or a PR template present | 07 §4.6 |
| `<github_status>` | Template slot 3 | A user-authored primary message, the GitHub layer active with `statusBlock` on and `gh` usable, and the status changed (§5.3.15); prepared once, never in preview or replay | §5.3.15 (replay: stripped) |
| `<new_diagnostics>` | End of the last edit-class tool result of a tool phase that wrote files | the session's verifier ran and checked at least one file, or a formatter changed one | §6.5 |
| `<untrusted_content>` | Inside `web_fetch`, `web_search`, browser and MCP tool results, around content from outside the session; around imported tool results; around a `run_program` result whose program received a wrapped result; around GitHub text in the GitHub read tools' results, in shell output with GitHub provenance and in reads of GitHub-provenance files, with `source="github"` and optional `author` | always, for those results | §4.13, 09 §21.3, 25 §13.5 |
| `<cleared_tool_result>` | Content of a cleared `tool` message | the result was cleared by tool-result clearing | §4.11 |
| `<user_messages>`, `<message>`, `<plan path="…">`, `<todos>`, `<fleet_mode_instructions>` | The plan seed, the first `user` message of the new context | an approved plan exit with `freshContext: true` | §5.16 |
| `<completion_checks>`, `<check_output>` | Result of a `task_complete` call that completion checks rejected; `<completion_checks>` also in the autopilot mode instructions (07 §5.3) | a completion check did not pass | §6.6 |
| `<worktree>` | End of an isolated subagent's result | the child ran in its own worktree | §7.2, 11 §8.5 |
| `<delegated_instructions>` | Start of a subagent's first `user` message | `task` called with `instructions` | §7.1, 11 §8.1.1 |
| `<skill-result>` | `agent-prompt` of a forked skill invoked by the user | the skill has `context: fork` | §8.2, 12 §4.11 |
| `<review-result>` | `agent-prompt` of a review command that named its model | `/review --model` or `/security-review --model` | 11 §6.3.5 |
| `<galaxy_runtime>` | Agent-backend system prompt additions | an agent backend serves the session | §11.1 |
| `<conversation_checkpoint>`, `<message>` | First block of a run's runtime part on a new backend session | the backend session is new | §11.3 |
| `<memory_consolidation>`, `<stored_memories>`, `<session_transcript>` | First `user` message of a consolidation run's `rem-agent`; `<message>`, `<tool_call>` and `<tool_result>` inside `<session_transcript>` | a consolidation run (07 §11.10) | 11 §4.4.10 |

**Markers.** Fixed bracketed and labeled text the model sees outside XML tags (tier 1).

| Marker | Where it appears | Condition | Section |
|---|---|---|---|
| `[imported tool call: <name>]`, `[imported tool result: <name>]`, `[imported tool result: <name>, error]`, `[… <n> characters omitted]` | Imported assistant message | session imported from a transcript or another agent | §4.13 |
| `[<mime> omitted: …]` | Tool result text | binary result omitted | §4.10 |
| `Command:`, `Output:` | `<user_shell_command_output>` | user ran a shell command | §4.12 |
| `Todos:` | `<todo_status>` | todos exist | §5.3.9 |
| `File:` | `<ide_selection>` | `selection` attachment | §5.3.1 |
| `mcp_server_id:`, `tool_name_prefix:`, `tool_ids:`, `other_tool_ids:` | Deferred-tool hint | deferred tools remain | §5.8 |
| `window:`, `previous_window:`, `final_window:`, `checkpoint:` | `<context_window>` | session-memory tools | §5.3.11 |
| `Account:`, `Default branch:`, `Branch:`, `Pull request:`, `Watch:`, `GitHub:` | `<github_status>` | As `<github_status>` | §5.3.15 |
| `Pull request`, `Title:`, `URL:`, `State:`, `Mergeable:`, `Checks (…):`, `Outcome:`, `Unresolved review threads:`, `Review decision:`, `Requested reviewers:`, `Linked issues:`, `Auto-merge:`, `Review threads on`, `Thread`, `Reviews:`, `Conversation:`, `CI failures for`, `Job`, `Check`, `Failed steps:`, `Annotations:`, `Log (step …):`, `Log (job tail; step unavailable, …):`, `Other checks:`, `Watch:`, `[same failure as <job>]`, `[job not identified]`, `[log unavailable]`, `[… <k> jobs omitted]`, `[results incomplete: …]`, `[… <k> lines …]`, `[… <k> characters omitted]`, `[… <k> earlier comments]`, `[… <k> threads omitted: size limit]`, `[… additional threads not scanned]` | GitHub read tool results | the tool ran | 25 §12 |
| `Repository:`, `GitHub CLI:`, `Scratch directory:` | `<github_repository>` | GitHub layer active | 07 §4.6 |
| `[… <k> lines omitted; read the full plan at <path>]` | Plan seed `<plan>` | plan over its budget | §5.16 |
| `Preview (first <n> chars):` | Large-output text | result spilled to a file | §6.4 |
| `[<k> more line(s)]` | `<code_context>` entry | excerpt cut | §5.3.14 |
| `[<k> more not shown]`, `[formatted, view before editing: …]` | `<new_diagnostics>` | caps reached; formatter changed files | §6.5 |
| `[Turn <i>]`, `[Message from <agent id>]`, `[Message]`, `[Response]`, `Completed turns:`, `Error:` | `read_agent` result | turns or a failure to report | §7.4 |
| `[Message from <agent id>]` | `user` message of the receiving session | message from another agent | §7.6 |
| `ARGUMENTS:` | `<skill-context>` | arguments given but no placeholder used them | §8.2 |
| `... <n> messages omitted ...`, `...<truncated>...` | Compaction summary message, original instructions | messages skipped; a message cut | §9.2 |
| `Co-authored-by:`, `Galaxy-Session:` (trailer keys) | `<git_commit_trailer>` | session option `coauthor` set | §10.1 |
| `[image omitted]` | Agent-backend conversation checkpoint | an image in the history | §11.3 |
| `<command` (prefix) | Shell run, read, and stop results | running, matched, started, promoted, busy, or stopped | 08 §9.2.3 (provisional; intergalactive/galaxy#829) |
| `<shellId:` (prefix) | Shell run and read results | completed or exited with error | 08 §9.2.3 (provisional; intergalactive/galaxy#829) |
| `[Output truncated.` (prefix) | View tool result | Text or PDF output truncated | P03.121 |
| `[page` (prefix) | View tool result | PDF text page header | P03.121 |
| `<no active shell sessions>`, `<no current command>` | Shell list results | no shell sessions or no current command | 08 §9.2.3 (provisional; intergalactive/galaxy#829) |
