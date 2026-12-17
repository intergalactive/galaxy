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
   `Galaxy.Runtime.Replay`, referencing only `Galaxy.Base` and the BCL. This
   preserves Core layering (`R1`/`R2`/`R7`) and requires no expansion of
   `core-exposed.txt` (`R5`).
2. **One explicit named rule object per table row, applied in fixed order.**
   Represent every request-level (§1), message-level (§2), environment-value
   (§3), and tool-result (§4) row as a dedicated `IReplayNormalizationRule`
   implementation with a stable rule ID (`S1.01`–`S4.13`), section, name, and
   ordinal position (1–49). `ReplayRequestNormalizer` executes these rules in
   their exact table order. Per-test extra tool-result normalizers
   (`ReplayToolResultNormalizer`, scoped to one tool name or all tools) execute
   in rule `S4.13`, strictly after all built-in normalizers.
3. **Catalog-backed recognizers and promoted tier-2 IDs.** Promote `S05-001`,
   `S07-001`, `S08-001`, and `S11-027`–`S11-030` from `strings/pending-ids.txt`
   into `src/Galaxy.Base/Strings/InterfaceStrings.gs`, preserving `S03-001` as
   an alias of `S18-019` sharing one resource key. Build all runtime-wording
   recognizers in `CatalogRecognizers` directly from `InterfaceStrings` so no
   tier-2 literals enter `Galaxy.Runtime.Replay`'s `#US` user-string heap
   (verified by `LiteralLint`). Map `S03-001`, `S18-019`, `S05-001`, `S07-001`,
   `S08-001`, and `S11-027`–`S11-030` in `strings/strings.map.json` to behavior
   tests in `Galaxy.Runtime.Replay.Tests`.
4. **Canonical request shape, pure string path normalization, and deep JSON
   diagnostics.**
   - `response_format` flattens `json_schema` / `jsonSchema` wrappers and
     recursively sorts all object keys.
   - Consecutive `tool` message runs sort by the preceding assistant message's
     `tool_calls` order before sequential `toolcall_0..n` re-keying; compact
     tool-call argument serialization preserves JSON key order and normalizes
     empty arguments to `{}`.
   - Working-directory and Windows relative-path normalization use pure string
     and invariant regex logic with no OS-dependent `Path` calls, so Windows
     and Unix inputs normalize identically on every OS leg.
   - Background-agent notification state phrases map to distinct canonical
     states (`${agent_completed}`, `${agent_failed}`, `${agent_idle}`) while
     keeping `S11-029` / `S11-030` tails verbatim.
   - `ReplayRequestComparer` compares normalized requests by deep JSON equality
     and reports exact JSON paths, difference kinds, and expected/actual
     previews on divergence.
5. **NativeAOT and trim safety.** All JSON parsing, cloning, canonicalization,
   and compact serialization use `System.Text.Json.Nodes` and `Utf8JsonWriter`
   with reflection JSON disabled, emitting zero `IL2xxx`/`IL3xxx` warnings.
6. **Table-driven golden coverage guard.** `Galaxy.Runtime.Replay.Tests` pairs
   every registered rule ID with before/after golden assertions and fails if
   any rule lacks a golden pair.

## Alternatives Considered

- **Monolithic regex pass over serialized request JSON:** Cheaper initially, but
  breaks JSON key-order preservation on tool-call arguments, corrupts JSON
  escapes during Windows path normalization, cannot cleanly sort consecutive
  tool runs or track per-conversation agent/call IDs, and prevents per-row
  golden coverage verification.
- **Embedding literal runtime strings inside normalizer patterns:** Violates
  tier-2 catalog ownership (`ADR-0009`) and is rejected by `LiteralLint`.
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
