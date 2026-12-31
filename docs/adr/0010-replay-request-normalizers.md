# ADR-0010: Replay Request Normalizers

- **Status:** Accepted
- **Date:** 2026-12-17

## Context

Record-and-replay tests match live model requests against recorded conversations
across every supported wire API (Chat Completions, Responses over HTTP and
WebSocket, Anthropic Messages, and Gemini Interactions) and across Linux, macOS,
and Windows. Matching happens on the canonical Chat-Completions-shaped request
body before wire conversion.

Volatile fields (models, headers, request options, system prompts, injected
notices, tool-call identifiers, parallel tool-result arrival order, OS-specific
working directories and path separators, shell tool names, ephemeral background
agent IDs, and runtime spill or status formatting) must normalize identically on
both live and recorded requests, while semantic changes (assistant content,
tool-call argument key order, background-agent completion/failure/idle state,
notification tails, and `response_format` schemas) must still fail matching with
clear diagnostics.

Additionally, recognizers of tier-2 runtime wording must read the central string
catalog in `Galaxy.Base` rather than embedding duplicate literals in product
code, and the replay leaf must remain NativeAOT- and trim-safe with zero
reflection.

## Decision

1. **Runtime leaf placement (`src/Galaxy.Runtime.Replay`).** Place replay
   normalization and comparison in the runtime leaf assembly
   `Galaxy.Runtime.Replay`, referencing only `Galaxy.Base.Strings` and the
   BCL. This preserves Core layering (`R1`/`R2`/`R7`) and requires no
   expansion of `core-exposed.txt` (`R5`).
2. **One explicit named rule object per table row, applied in fixed order.**
   Represent every request-level, message-level, environment-value, and
   tool-result row as a dedicated `IReplayNormalizationRule`
   implementation with a stable rule ID (`S1.01`–`S4.13`), section, name, and
   ordinal position (1–49). `ReplayRequestNormalizer` executes these rules in
   their exact table order. Before allocating MCP aliases or invoking per-test
   callbacks, repeat the replayable message and tool-content rules in that
   order until the serialized messages stop changing. A later rule can expose
   a valid JSON container to an earlier rule; the first result must already
   include the earlier rule's effect. Use replay semantics on these passes:
   do not unwrap transport envelopes, reclassify interruptions, or allocate
   new tool-call IDs. Fail without producing a result if four replay passes
   do not converge. S2.16 allocates aliases once from the retained content.
   Rule `S4.13` invokes caller callbacks once, outside the fixed-point loop.
3. **Catalog-backed recognizers and promoted tier-2 IDs.** Promote `S05-001`,
   `S05-006`, `S05-033`, `S07-001`, `S08-001`, `S08-012`, `S08-164`, `S11-006`,
   `S11-027`–`S11-030`, `S18-029`, and `SX-045` through the
   [catalog promotion path](../../strings/README.md). Preserve the existing
   `S03-001` alias of `S18-019` and reuse `S18-027` for spill headers. Build
   recognizers of catalog wording in `CatalogRecognizers` from
   `InterfaceStrings`, not duplicate product literals. Third-party `gh`
   output has its own replay patterns. Each promoted ID has a reachable key reference in its
   owning behavior test in `Galaxy.Runtime.Replay.Tests`.
   The S08-001 tool-list slot accepts comma-space-separated tool names,
   including dotted names, but not appended prose.
4. **Canonical request shape, pure string path normalization, and deep JSON
   diagnostics.**
   - Require a `messages` array. Malformed requests do not compare equal to
     an empty conversation.
   - `response_format` flattens `json_schema` / `jsonSchema` wrappers and
     recursively sorts all object keys. If both wrappers are objects,
     `json_schema` wins regardless of property order. Explicit `null` remains
     distinct from omission.
   - Consecutive `tool` message runs sort by the preceding assistant message's
     `tool_calls` order before sequential `toolcall_0..n` re-keying; compact
     tool-call argument serialization preserves JSON key order and normalizes
     empty arguments to `{}`.
   - Path rules share lexical boundaries for quoted paths with spaces,
     adjacent paths in lists, and Unicode path components. Free-text path
     matchers exclude tag and identifier prefixes. Relative-path
     rules leave absolute paths and canonical workdir tokens alone. Match
     Windows drive and backslash UNC paths case-insensitively and Unix paths
     case-sensitively, with literal backslashes and directory whitespace, on
     every host. With an explicit Unix workdir this also applies to relative
     typed paths. A bare drive
     designator (`C:`) is relative, not the drive root. Treat a
     `//host/share` prefix as UNC only
     when the caller sets `ReplayNormalizationOptions.WindowsPathFlavor` from
     explicit recording metadata; otherwise it is Unix. The unqualified
     “case-insensitive” wording needs clarification. Workdir rewriting
     leaves canonical spill and cleared-result paths unchanged for any workdir.
     With a `/` workdir it also leaves protocol closing tags alone and
     preserves paths starting with `//` in both text and typed arguments.
     Cleared-result notices recognize a
     configured session directory whether or not its workdir prefix is
     already aliased. In a cleared-result path slot, prefer the configured
     session match over the generic matcher. Without that match, infer the
     path flavor before rewriting separators so Unix backslashes stay literal.
     Match complete cleared-result blocks without backtracking.
     For catalog-shaped spill and cleared-result notices,
     use the complete path slot, including spaces, before token scanning
     or substituting configured session directories in free text.
     Discard an oversized-output preview only when the S18-027 path's final
     segment is the exact canonical spill filename produced by S4.01. The
     spill anchor and filename checks treat backslashes as separators only
     on Windows-flavored paths.
     Tool arguments are traversed
     through nested arrays while keeping free text and named path fields distinct.
     S3.02 rewrites backslashes only in a whole, unquoted relative token
     delimited by unescaped whitespace, such as `a\b\c` or `src/lib\App.gs`.
     Nonempty components use Unicode letters, numbers, combining marks,
     UTF-16 surrogate code units, or `.`, `_`, and `-`. A single `/` or `\`
     separates components, and at
     least one separator must be a backslash for a rewrite. A rooted token
     (leading `/`, `\`, or `~`, a drive designator, or UNC) and suffixes
     embedded in ineligible tokens are not rewritten. S3.01 still handles
     paths under the configured workdir. Quoted paths and paths with spaces
     or other punctuation are outside S3.02's interim scope pending
     [intergalactive/galaxy#104](https://github.com/intergalactive/galaxy/issues/104).
     Quote shielding resets at each line for both recorded and live text,
     so an unmatched quote or apostrophe cannot hide paths on later lines.
   - Message text rewrites operate on decoded JSON string values, not JSON
     keys, escapes, or structural syntax. Path rewrites also decode nested
     JSON containers inside those values, preserving untouched tokens.
     Undecodable string values remain unchanged; an undecodable property name
     prevents conversion of embedded JSON text to a structured value.
     Apply memory protection after identifying JSON boundaries:
     preserve complete `<memories>` blocks in decoded values and across user
     text parts, including structured parts inside a memory block. Image and
     JSON boundaries still apply to notice stripping after flattening.
     Preserve unrelated message metadata and already-empty metadata objects.
     Drop a metadata object only when removing memory IDs makes it empty.
     Notice stripping treats LF and CRLF as complete line breaks and matches
     only flat textual spans from an opening tag to the first exact closing
     tag, with no XML comment or CDATA semantics. An opener has a bare tag
     name or whitespace-separated `name="value"` or `name='value'` attributes,
     with optional trailing whitespace before `>`. Malformed openers are
     literal text. Any same-name opening or closing tag prefix in the body,
     regardless of case, leaves the candidate as text. Nested
     notices may therefore cause a mismatch; see
     [intergalactive/galaxy#69](https://github.com/intergalactive/galaxy/issues/69). Whole
     tool interruption forms require a scalar or one text part. Classify
     the original result, before rewriting. Comparison preserves that
     classification even when a rewrite produces identical text.
     `ToReplayInput()` carries the original classification separately
     from the wire JSON. Transport envelopes and JSON sorting are applied to
     scalar tool text and to both bare strings and typed text in tool result
     parts. `ToReplayInput()` marks tool content as already processed
     by the transport-envelope rule, so nested or newly JSON-shaped
     payloads are not interpreted as transport envelopes on replay.
     Normalized messages and replay-input bodies are
     exposed as deep copies so edits cannot shift that classification to a
     different message. Per
     [#53](https://github.com/intergalactive/galaxy/issues/53), the
     exact set is `S18-019` (alias `S03-001`), `S05-033`, `S08-012` with a
     complete JSON argument and `S05-033` as its message, both `S05-006`
     forms, and `S08-164`. Match the full catalog text as written, including
     the handler template's `Error: ` prefix; do not accept case or
     punctuation variants, legacy wording, or wrappers. `S08-031` is an
     invalid shell-ID error, not an interruption.
   - Per-test tool callbacks receive the whole result after built-in rules.
     Set `decodeJsonStringValues: true` to opt in to decoded value callbacks.
     Tool filters can match the pre-alias tool name.
     Background-agent aliases are discovered across a result before rewriting
     it. Truncate background-start sentences only in task results. For
     read-agent results, require the catalog heading and ordered status fields
     at the start of a top-level text part, after an optional BOM. Do not
     search embedded JSON or skip leading blank lines. Discover and replace
     the ID and normalize counters at the first matching header only.
     Parse the ordered fields without backtracking across ID boundaries.
     Render the alias and counters from the same raw-header parse, but keep
     the raw ID when its alias contains a control character or field delimiter. Without
     a header, skip read-agent status and ID normalization. Trim other tools
     normally, keep quoted intent text unchanged, and remove standalone turn
     separators only outside complete memory blocks.
   - Background-agent notification state phrases map to distinct canonical
     states (`${agent_completed}`, `${agent_failed}`, `${agent_idle}`) while
     keeping `S11-029` / `S11-030` tails verbatim.
     Raw agent IDs are always registered separately from allocated alias names.
     Bare-ID rewriting applies to agent results and unnamed results, not
     results with a resolved non-agent tool name.
     Re-normalize a result with `NormalizedReplayRequest.ToReplayInput()` so
     its aliases are not mistaken for raw IDs. Serialized wire JSON does not
     carry that provenance.
   - MCP skill aliases are allocated in ordinal object-key order (including
     embedded JSON) and array order. Within nested JSON text, splice only
     changed string values, retaining property order, duplicate keys, outer
     padding, and the spelling of untouched tokens. Both native and JSON-text
     tool results skip image, file, and tool-reference objects and visit only
     the `text` field in text parts. Where S2.18 unwraps a success envelope, only its
     payload allocates aliases; retained envelopes keep their other fields
     eligible. Discarded spill previews and other replaced result text do
     not allocate aliases. Parallel results allocate aliases in assistant
     tool-call order after notice-only messages have been dropped.
     Scan skill blocks across adjacent user text parts without crossing
     memory, image, or structured JSON boundaries. Frontmatter removal, file
     sorting, and MCP header aliasing share a flat scan: a second opening
     leaves the previous candidate literal and can start its own block.
     Remove frontmatter only
     beneath the base-directory header at the start of the skill body.
     Sort only under the exact standalone `Additional skill files available if needed:`
     heading, by separator-normalized text, using the
     original line as an ordinal tie-breaker without changing its spelling.
     Strip the leading plan marker only on the first pass.
     Aliases only change identity attributes and
     the declared MCP skill root and its descendants on that server, even if
     the root directory differs from the skill name. URIs with dot segments
     and other resources and instructions stay unchanged.
     Compaction recognition checks the start of the joined user message, and
     compaction payloads already represented
     by a canonical SHA-256 digest are not hashed again.
   - `ReplayRequestComparer` compares normalized requests by deep JSON equality
     with ordinal property names and without rounding JSON numbers. It reports
     exact JSON paths, difference kinds, and expected/actual previews on divergence. Property names that
     are not identifiers use JSON-quoted bracket notation. Missing or extra
     array elements have indexed paths, and an absent value differs from `null`.
     `true` and `false` are different values of the same JSON type.
5. **NativeAOT and trim safety.** All JSON parsing, cloning, canonicalization,
   and compact serialization use `JsonDocument`, `System.Text.Json.Nodes`,
   and `Utf8JsonWriter` with reflection JSON disabled. The full-trim probe
   checks JIT/native parity and rejects `IL2xxx`/`IL3xxx` diagnostics.
6. **Table-driven golden coverage guard.** `Galaxy.Runtime.Replay.Tests` pairs
   every registered rule ID with before/after golden assertions and fails if
   any rule lacks a golden pair.

## Alternatives Considered

- **Monolithic regex pass over serialized request JSON:** Cheaper initially, but
  breaks JSON key-order preservation on tool-call arguments, corrupts JSON
  escapes during Windows path normalization, cannot cleanly sort consecutive
  tool runs or track per-conversation agent/call IDs, and prevents per-row
  golden coverage verification.
- **Embedding catalog literals inside normalizer patterns:** Violates
  [tier-2 catalog ownership](0039-tier2-string-catalog-and-test-map.md)
  and is rejected by `LiteralLint`.
- **Using `System.IO.Path` for working-directory normalization:** Produces
  platform-dependent behavior for Windows paths tested on Linux/macOS CI legs.

## Consequences

- Every replay normalization row is independently inspectable, ordered, and
  guarded by a golden pair in CI.
- Accumulated ID mappings (`ToolCallIds`, `AgentIds`, `McpServerIds`,
  `McpSkillHashes`, `McpManifests`) are returned on `NormalizedReplayRequest`
  for reuse by the replay proxy's reply rendering and recording slices.
- Future wire-level message merging, replay outcomes, scripted replies, and
  record-mode capture build directly on `ReplayRequestNormalizer` and
  `ReplayRequestComparer` without changing the normalization rules.
