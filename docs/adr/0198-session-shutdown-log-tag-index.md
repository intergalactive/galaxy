# ADR-0198: session.shutdown, session.log, the tag-index lint and the p03-a checkpoint

- **Status:** Accepted
- **Date:** 2026-12-29

## Context

P03.78 closes the first P03 exit (`p03-a`). It adds two session methods from
spec 02 §8.1, checks the model-visible tag index of spec 18 §12 against the
runtime and the replay normalizer, and extends the canonical event golden of
spec 03 §6.3 through `session.shutdown`.

Spec 18 §1.4 and §12 name the tags and tier-1 markers the model can see. Spec
19 §2 lists the blocks that replay removes from user messages. The owner
decided (intergalactive/galaxy#682) that 19 §2 is authoritative. The direct
removal set is exactly seven markers: the leading `[[PLAN]]` with the
whitespace after it, `<current_datetime>`, `<reminder>`, `<system_reminder>`,
`<agent_instructions>`, `<mode_changed_notice>` and `<github_status>`.
`<reminder>` and `<github_status>` need no runtime emitter yet. `<code_context>`
and `<context_window>` are marked `(replay: inside <system_reminder>)`. They
leave with their enclosing reminder and are not direct removals.

## Decision

### Methods

- `session.shutdown {type?, reason?, detachSessionEndHooks?}` returns `null`.
  It runs the existing P03.19 close sequence: it emits `session.shutdown` with
  `shutdownType` and, for `type: "error"`, `errorReason`; flushes; disposes;
  and removes routing last, so subscribers see the event before the session
  disappears. The reply is written after the close completes. A `type` other
  than `routine` or `error` fails with `-32602` (SX-005) and leaves the
  session open. The handler releases its request lease before closing, as
  `features.read` does, and bypasses the session barrier. Otherwise the close
  would wait for the request that started it.
- `session.log {message, level?, type?, ephemeral?, url?, tip?}` returns
  `{eventId}`. `level` selects the event: `info` (the default) emits
  `session.info` with `infoType`, `url` and `tip`. `warning` emits
  `session.warning` with `warningType` and `url`. `error` emits
  `session.error` with `errorType` and `url`. Any other level fails with
  `-32602`. For every level and category, `ephemeral: true` uses the ephemeral
  lane; omitted or false is durable. This choice is local to `session.log`.
  Terminal run errors retain their existing durability.
- Both methods are marked `experimental` in `api.schema.json`. Spec 02 §5.6
  says that a surface missing from its stable-core table is experimental. A
  connection must therefore opt in with `connect {experimental: true}`.
  The direct in-process door retains its normal exemption.

### One catalog of model-visible tags

`Galaxy.Runtime.Core.Prompts.ModelVisibleTags` holds runtime assembly's tag
names and tier-1 markers. Its helpers are `Open`, `Close`, `Start`, `Wrap`,
`Block` and `Omitted`. Runtime assembly uses these definitions; fixed prompt
templates can also contain markup if the index declares it. The catalog
lists `ReplayDirect`, the seven direct removal markers.

### The tag-index lint

`test/Galaxy.Architecture.Tests/TagIndexLint.gs` and `TagIndexLintTests.gs`
check five things:

1. **Declared.** Every catalog tag and marker has a row in the verbatim copy
   of both 18 §12 tables (`TagIndex/tag-index.md`), including the trailer
   keys. An index row with no runtime emitter is allowed. The index includes
   self-closing `<model>`, `<code_change_instructions>` and the literal
   `<unknown>` command marker; no interim supplement remains.
2. **No bypass.** A small G# lexer reads string literals at model-visible
   assembly sites across `Galaxy.Runtime.Core`, `Galaxy.Runtime.Tools`,
   `Galaxy.Runtime`, and the shared offered-tool text. It leaves out replay
   recognition, transport diagnostics, host logs and generated output.
   The lexer understands escapes, `$name` and `${…}`
   interpolation, comments and character literals. A literal that contains
   `<tag` or `</tag` followed by whitespace, `>`, `/`, an interpolation or
   the end of the literal is a violation. So is `<` or `</` directly before
   an interpolation. The lint found and fixed two such notices,
   `<working_directory_changed>` and `<tools_changed_notice>`.

   The same files may call `Open`, `Close`, `Start`, `Wrap` and `Block` only
   with a catalog tag const, such as `ModelVisibleTags.Session`, so a bare
   string such as `Open("new_tag")` fails. Calls inside interpolations
   count. A plain identifier passes only when the file binds it with
   `for x in F` or `let x = F[…]`, where `F` is a `[]string` field that
   holds nothing but catalog tag consts and `""`. An identifier that is
   also a parameter name fails. Two emitters that forwarded a tag parameter
   now pass the const at the call site.

   `Galaxy.Base.Strings.PromptStrings` declarations and rendered values
   are checked against the index, as are active `InterfaceStrings` templates
   selected by spec 19's replay-compared and other model-visible classifications
   (`TagIndex/model-visible-interface-strings.txt`), after removing declared
   substitution slots. Aliases are checked as rendered, including line
   aliases. The lint skips the exact session-log-only variant of S08-012 and
   exact bracketed prose, such as the shell-busy and shell-context notices.
   Pending [#804](https://github.com/intergalactive/galaxy/issues/804), it
   exempts only `<note>` in S08-064 and `<error>` in S08-065, including their
   closing tags. The prescribed `web_fetch` output is unchanged.
3. **Replay agreement.** Three sets must be equal, compared in both
   directions: the catalog's `ReplayDirect`; the index rows whose Section is
   marked `(replay)` or `(replay: stripped)`; and the 19 §2 user-message
   rows whose result is `removed` and that are not nested inside another
   block (`TagIndex/replay-normalizations.md`). A row marked
   `(replay: inside …)` is indirect. The two annotations are parsed
   independently, so a row that carries both fails as "both". An indirect
   row that is marked direct fails the set comparison.
4. **Catalog closure.** Reflection reads every `const` string field of
   `ModelVisibleTags`. Their values must equal `Tags ∪ Markers`, with no
   duplicates, so a new const left out of both lists fails.
5. **Behavior.** The replay normalizer strips each direct marker from a user
   message. It removes `<code_context>` and `<context_window>` inside
   `<system_reminder>` and keeps them byte-for-byte when they stand alone.

Negative tests feed the lint an undeclared tag, an undeclared marker, stray
tag literals, tag builders called with a bare string, a non-tag const, a
nested call, an unresolved parameter or a loosely typed array, a const
outside `Tags ∪ Markers`, a list entry without a const, a row marked both
direct and nested, `<code_context>` or `<context_window>` marked direct, and
a catalog without `<github_status>`. Each must fail.

When 18 §12 or spec 19 visibility classifications change, update their
test-data copies in the same PR. Every later slice that adds a model-visible
tag adds its catalog entry and index row.

### Canonical golden and scenario

`conformance/goldens/p03-a.events.golden.json` extends the canonical sequence
through `models.list`, `session.log` and `session.shutdown`. Two checks
produce it, and both are offline and replayed:

- the in-process Base test, inside the existing streamed-send request golden;
- the runtime-tier scenario `replay-002`, through the .NET driver and the
  built `galaxy-runtime` under `--replay --offline`.

The Base test counts connections: it asserts zero outbound dials and zero
DNS lookups. The runtime tier does not count them. It runs the spawned
runtime under `--offline` with replay, so a request that misses the
recording surfaces as a replay `session.error` and fails the event golden
instead of reaching a provider. The owner confirmed no runtime-tier counting
proxy or new knob is required. The scenario reuses the a0 recording. A
changed request misses replay, as ADR-0190 shows.

`replay-002` is mapped to 02-U035 (02 §8.1), 03-U041 (03 §6.3),
04a-U021, 16 §12.5.2 and 16 §12.6. The P03.78 fragment also associates it
with 18-U087, whose direct lint evidence remains the Architecture tests.

## CI

The slice asks for a separate required CI job named `p03-a`. This ADR
replaces that job with the `p03-a0` pattern (ADR-0190), to stay within the CI
budget that issue #433 set. A separate job would start extra runners on all
three operating systems and rebuild the solution that the product legs
already build and test. The facts below give the same evidence on the same
platforms with no new runners. The owner ratified this arrangement in #750.

`p03-a` is a set of ordinary xUnit facts with `Scenario=p03-a` traits:

- the runtime-tier fact, in `Galaxy.Conformance.Tests`;
- the canonical, `session.log`, `session.shutdown` and P03.10
  projection-determinism facts, in `Galaxy.Base.Tests`;
- the P03.17 response-first fact and the twelve lint facts, in
  `Galaxy.Architecture.Tests`.

Every selected per-RID product leg already runs these facts in its single
`dotnet test Galaxy.slnx` invocation. The legs include `linux-x64`,
`osx-arm64` and `win-x64`, so the facts run on Linux, macOS and Windows.

`ci/checkpoint_p02.py` now lists them in `P03A_CASES`, and its collector reads
the Architecture TRX alongside Base and Conformance. The collector requires
exactly one passing result for each fact. The required `gate` verifies that
evidence from every selected RID. This adds no runner jobs and no extra test
invocations; the CI cost is only the new facts' runtime. PR RID selection is
unchanged ([ADR-0183](0183-default-pr-rids-for-managed-work.md)): main,
nightly and manual runs supply macOS coverage when a PR does not select it.

## Owner resolution (2026-12-30)

[The owner decision](https://github.com/intergalactive/galaxy/issues/750)
resolves the interim choices:

- **Null result schema.** SchemaGen and the SDK support a plain `null`
  result; the runtime returns JSON `null`. No reserved type is necessary.
- **`detachSessionEndHooks`.** The field is accepted and ignored until
  `sessionEnd` hooks exist (P07).
- **Close reason.** `session.shutdown` reuses the server-shutdown close
  reason. It closes the session even when other connections own it.
- **`session.log` type default.** With `type` absent, the event carries
  `"notification"` as its `infoType`, `warningType` or `errorType`.
- **Idle timeout.** The idle sweep closes through the normal lifecycle with
  internal `TimedOut`, emitting one `session.shutdown` with
  `shutdownType: "routine"` and no `errorReason`. Resource-release failures
  still reach sweep diagnostics rather than changing the public reason.

## Alternatives Considered

- **A dedicated `p03-a` job on three OSes.** Rejected. It would rebuild the
  solution on three extra runners for facts that the product legs already
  run, against the CI budget of issue #433.
- **Scanning every string in the solution for tag literals.** Rejected. The
  scan would match unrelated diagnostics and file patterns. Generic label
  markers such as `Command:` are checked from catalog to index, not by
  scanning code.
- **Treating nested reminder blocks as direct removals.** Rejected by the
  owner decision. It would remove standalone `<code_context>` and
  `<context_window>` blocks, which 19 §2 compares exactly.

## Consequences

- Adding a model-visible tag now requires a catalog entry and an index row.
  The lint fails otherwise.
- A spec change to 18 §12 or 19 §2 must update the test-data copies. The
  agreement check then shows any replay drift.
- `p03-a` evidence is part of `checkpoint-p02` on every selected RID. No new
  runner time is needed.
- Threading the shutdown type and error reason through the close path
  changes two signatures. Their async-discipline suppression keys change
  with them; the reasons are unchanged.
- `session.shutdown` releases its own request lease on both dispatch paths:
  the framed request pipeline and direct dispatch. Otherwise the handler
  would wait on its own lease while it retires the session.
