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
  `-32602`. `ephemeral: true` emits through the ephemeral lane.
- Both methods are marked `experimental` in `api.schema.json`. Spec 02 §5.6
  says that a surface missing from its stable-core table is experimental. A
  connection must therefore opt in with `connect {experimental: true}`.

### One catalog of model-visible tags

`Galaxy.Runtime.Core.Prompts.ModelVisibleTags` holds every tag name and
tier-1 marker that runtime code emits. It also has the helpers `Open`,
`Close`, `Start`, `Wrap`, `Block` and `Omitted`. Every prompt, attachment,
tool-result, user-message and system-prompt emitter builds its tags from this
catalog. The refactor keeps the output byte-identical: the existing request
goldens and projection tests pass unchanged. The catalog also lists
`ReplayDirect`, the seven direct removal markers.

### The tag-index lint

`test/Galaxy.Architecture.Tests/TagIndexLint.gs` and `TagIndexLintTests.gs`
check five things:

1. **Declared.** Every catalog tag and marker has a row in the verbatim copy
   of the 18 §12 tables (`TagIndex/tag-index.md`) or in the interim
   supplement (`TagIndex/index-supplement.md`). An index row with no runtime
   emitter is allowed.
2. **No bypass.** A small G# lexer reads the string literals in
   `src/Galaxy.Runtime.Core/{Agent,Prompts,PromptPreparation,Events}`, except
   the catalog itself. The lexer understands escapes, `$name` and `${…}`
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

The index copy omits one Markers row: the commit-trailer keys of
`<git_commit_trailer>` (18 §10.1), which have no runtime emitter yet. When
18 §12 changes, update the copies in the same PR. Every later slice that adds
a model-visible tag adds its catalog entry and index row.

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
instead of reaching a provider. The runner has no hook to inject a counting
proxy or environment into the spawned runtime, and adding one would change
the runner contract, so a counted runtime-tier assertion is left to a later
slice. The scenario reuses the a0 recording. A changed request misses
replay, as ADR-0190 shows.

The manifest has no sections for spec 02 or 03, so `replay-002` declares the
replay sections 16 §12.5.2 and 16 §12.6 and the close requirement 04a-U021.
The lint facts cover 18-U087 through the P03.78 fragments.

## CI

The slice asks for a separate required CI job named `p03-a`. This ADR
replaces that job with the `p03-a0` pattern (ADR-0190), to stay within the CI
budget that issue #433 set. A separate job would start extra runners on all
three operating systems and rebuild the solution that the product legs
already build and test. The facts below give the same evidence on the same
platforms with no new runners. The deviation awaits owner ratification.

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

## Interim choices

These answer questions the spec leaves open. Revisit them when the spec
settles.

- **Null result schema.** SchemaGen rejects a bare `null` result (SG028).
  Naming the definition `SessionShutdownResult` collides with a generated
  type (SG024). The `session.shutdown` result is therefore
  `anyOf [SessionShutdownReserved, null]`, and the runtime always returns
  `null`.
- **`detachSessionEndHooks`.** The field is accepted and ignored until
  `sessionEnd` hooks exist (P07).
- **Close reason.** `session.shutdown` reuses the server-shutdown close
  reason. It closes the session even when other connections own it.
- **`session.log` type default.** With `type` absent, the event carries
  `"notification"` as its `infoType`, `warningType` or `errorType`.
- **Ephemeral errors.** An ephemeral `session.error` stays durable unless its
  `errorType` is `log`. The existing emission rule forces this.
- **Index gaps.** The runtime emits three entries that 18 §12 does not list:
  - `<model>`, inside `<model_information>` (07 §4.4.1);
  - `<code_change_instructions>`, a system prompt section (07 §4.4.1);
  - the `<unknown>` command value, in `<user_shell_command_output>` (18 §4.12).

  They live in `TagIndex/index-supplement.md` until the index lists them.
  None of them may be marked for replay.

## Alternatives Considered

- **A dedicated `p03-a` job on three OSes.** Rejected. It would rebuild the
  solution on three extra runners for facts that the product legs already
  run, against the CI budget of issue #433.
- **Scanning every string in the solution for tag literals.** Rejected. The
  scan would match diagnostics, file patterns and the interface string
  catalog, whose prompt texts are owned verbatim by spec 19. The lint covers
  the Runtime.Core folders that assemble model-visible text. Generic label
  markers such as `Command:` are checked only from catalog to index, not by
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
