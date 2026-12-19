# ADR-0039: Tier-2 String Catalog and Test Map

- **Status:** Accepted
- **Date:** 2026-12-17

## Context

Clients, replay comparisons and tests depend on exact interface wording.
Scattering it across product assemblies risks unnoticed drift. A table of
test names alone does not establish that a compiled test references the ID.
We need checks that work without loading product or test code into the
verifier and without access to a separate specification at build time.

## Decision

1. [Galaxy.Base.Strings](../../src/Galaxy.Base.Strings/InterfaceStrings.gs)
   owns active messages. [ADR-0023](0023-dotnet-sdk-options-validation-and-errors.md)
   puts it in a standalone assembly for SDK consumers. Other products format
   by ID and typed slots. A
   whole alias resolves to the same resource; a line alias selects a single
   line and its slots. Ordered alternatives remain independently selectable.
   The index assigns each bare `<name>` spelling exactly one intent per entry:
   a slot with a public name, or a literal. This includes bare opening tags;
   verification does not infer intent by pairing tags. Literal declarations
   apply to every occurrence of the spelling, even ones that read like
   placeholders, so review them against the source. Closing, self-closing
   and attributed forms need no declaration, but their names cannot be slots
   anywhere in the same entry. Active bindings must exactly match the index. Only
   declared `<spelling>` tokens are substituted; alternatives and line aliases
   use the declarations present in that text. Verification rejects unclassified
   tokens and slot spans that overlap literal XML, including attribute values
   and Unicode XML names. Public names start with an ASCII letter and contain
   only ASCII letters, digits, spaces, `_`, `-` and `.`. Active spellings use the
   same grammar except the exact source token `<m:ss>` (`minutesSeconds`)
   and `<names joined by ", ">` in `S08-001` (`joined names`).
2. Commit [strings.index.json](../../strings/strings.index.json) as the
   deterministic baseline generated from explicitly supplied Markdown.
   Regeneration carries forward reviewed angle intent by ID; the source
   comparison checks the Markdown-derived fields separately.
   Preserve literal text, separators, message layouts, alias targets,
   contract targets and withdrawn IDs. Author contract wording in the
   resource and check its word count within ±25% of the target. Verify angle
   intent in complete contract examples, not just fixed message text. At
   promotion every declared slot must occur in the expanded resource; literals
   that only illustrate surrounding markup need not be emitted. An ID is
   active or in [pending-ids.txt](../../strings/pending-ids.txt), never
   both. Withdrawn IDs belong to neither and cannot be reused.
3. [Literal lint](../../tools/Galaxy.StringCatalog/CatalogChecks.gs) reads
   the `#US` user-string heap of each compiled solution product except the
   catalog owner, `Galaxy.Base.Strings`, using the [metadata reader](0005-layering-exposure-and-seam-registry.md).
   Reject exact catalog literals, including pending wording. Contract
   examples and editorial identifiers are not messages. Review exceptions
   in [literal-lint-allowlist.txt](../../strings/literal-lint-allowlist.txt)
   by exact text and assembly, using `*` only for shared structural tokens.
4. [strings.map.json](../../strings/strings.map.json) associates each active
   ID, aliases included, with an owning slice, test assembly, type and
   method. [Inspect IL](../../test/Galaxy.Architecture.Metadata/TestReferences.gs)
   for the ID as `ldstr` or a `StringKeys` field/accessor reference on a
   reachable normal control-flow path. Include the test's async state machine,
   but not delegate bodies, helpers or exception-only paths. Require a public
   test on a visible, concrete type. Reject explicit non-empty `Skip` properties; platform-gated facts
   and theories can run on other CI legs.
5. Both native CI scripts run `galaxy-stringcatalog verify` against managed
   Release outputs after building the solution. The tool compares the committed
   index to canonical serialization and discovers products and test assemblies
   from `Galaxy.slnx`. Comparing to regenerated Markdown requires an explicitly
   supplied source; public CI checks the parser with fixtures instead. The
   [maintenance guide](../../strings/README.md) describes regeneration and local checks.

## Alternatives Considered

The earlier stack-based tag-pairing heuristic tried to infer slots from
unmatched openers. Real markup, adjacent slot tokens and nesting made that
ambiguous, and a line could lose its original classification. Explicit
declarations supersede the heuristic.

Source-text searching would count comments, miss compiled constants and
confuse neighboring tests. Runtime discovery via reflection would require
loading test dependencies and complicate NativeAOT. Requiring every future
message immediately would hide which feature owns its behavior and tests.

## Consequences

Promotions update the resource, pending list, test and mapping together.
Compiled evidence proves a key reference, not that every execution path
asserts the right output; tests still have to run. Heap checks catch exact
embedded strings, not arbitrary runtime concatenation. Changes to compiler
lowering or test attributes may require updating the compiled fixtures.
