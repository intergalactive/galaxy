# ADR-0011: Schema Compatibility and Generated-Code Golden Gates

- **Status:** Accepted
- **Date:** 2026-12-17
- **Updated:** 2026-12-29

## Context

[ADR-0006](0006-contract-schema-bundle-and-lint.md) and
[ADR-0007](0007-generated-contracts.md) establish lint, deterministic bundle
digests and G# generation. Lint does not compare the candidate's behavior to
the previous contract. A compatibility checker that only looks for known bad
edits can silently miss a constraint, a composed branch or a stable caller
of an experimental definition.

## Decision

### Compatibility defaults to deny

`Galaxy.SchemaGen compat (--base-git <ref> | --base-dir <dir>) [--candidate <dir>]`
compares the API, session events, lifecycle diagnostics and optional remote
contract. The candidate defaults to `schema/`. Git mode verifies and resolves
a commit in the candidate's repository and reads its schema blobs directly.
It never consults a directory with the supplied ref's name. Directory
baselines require `--base-dir` and are not used in CI.

Unchanged schemas pass. Changed schemas pass only for explicit safe edits:

| Edit | Proof required |
| --- | --- |
| Descriptive or deprecation annotations | Only established annotations such as `title`, `description`, `examples`, `$comment`, `deprecated`, `x-deprecated-since`, and `x-replaced-by`. |
| New named surfaces | Definitions, RPC method leaves and named event payloads in the `events` map may be added. Adding a branch to a general schema union is not a named-map addition. |
| Optional property additions | A direct object shape with no restrictive extra-property rule; existing keys retain their relative order and existing fields are checked independently. |
| Simple scalar edits | Request widening or response narrowing, proven by scalar type-set inclusion, scalar enum-set inclusion or exact integer bounds on the same keyword. Closed enum comparisons do not infer equality from numeric rounding. Definitions and persisted data are invariant; a declared open string enum may add values outside persisted data. |
| Stability and removals | Promotions are allowed and demotions are never waived. Stable RPC or field removal through the explicit deprecation path requires a protocol bump and an existing `deprecated: true` / `x-deprecated-since` annotation at least two calendar months old. A protocol version decrease is an error. Only an increase at the recognized remote version marker or handshake literal (`const` or singleton `enum`) is exempt from the usual compatibility checks. |
| Required persisted rename | The old key remains declared and is marked deprecated, and its sole unclaimed replacement is a newly added **optional** key with the same direct wire shape. Use `x-replaced-by` to disambiguate. Historical records containing only the old key must still validate. Later removal requires the two-month window and an open candidate object or an extra-property rule matching the old key's direct wire shape. Persisted findings are never waived. |

Adding an optional typed property to an open object is additive under the
Galaxy contract. This assumes persisted records contain only keys Galaxy
declared in some revision, not arbitrary values under undeclared keys. A
record with an undeclared `source: 42`, for example, would fail a new
optional `source` string constraint. The gate compares two snapshots and
cannot detect a key removed before the baseline. Do not reuse a retired
persisted key for a different type.

The optional-property proof also covers a direct open definition referenced
by an open `allOf` record. No ancestor or other member validating the same
object may require the added key, and no other member may declare it. A
record's own payload reference qualifies if the other members leave that
property unconstrained. Disjoint, required event tags allow the same proof
through referenced record choices. A plain homogeneous array whose items
reference that event union, such as `session.getMessages` history, retains
the same proof for optional payload fields and appended disjoint records.
Arrays with additional constraints do not qualify for this proof.
Closed members, `unevaluatedProperties`, and enclosing `const` or `enum`
constraints remain opaque. Inline event choices remain opaque for this
proof when their enclosing object declares property rules.

Any other edit is a finding, including other changes under `allOf`, `anyOf`,
general `oneOf` or other opaque applicators, `$ref` retargeting, ref sibling changes,
and edits to constraint keywords outside the proven profile. An unchanged
reference does not hide edits to its target. The resolver tracks local
references in their authored resource and combines use sites from both
revisions. A stable path to an experimental target stays stable, including
references to boolean schemas. Replacing or removing a parent, changing
its requiredness, or reordering its fields is not waivable if it has a
stable descendant, inline or reachable through resolved references.
Requiredness checks use the named rule, or the effective extra-property
rule when the key is not declared. Pattern-bearing objects remain opaque:
the whole-object check protects all pattern and extra-property rules in
both revisions. An explicit property cannot waive a break to stable uses
of an extra-property or pattern rule it replaces or narrows; that includes
inline rules inheriting stability, including boolean schemas. A target
used in both request and response positions is structurally invariant, even
when those uses occur in different revisions. References from named
definitions also carry invariance to their targets. A target used by
composition cannot use the simple edit proofs for that dependency.
Unresolved, external or dynamic recursive references cannot establish
compatibility for changed contracts.

Findings block by default. `schema-break-ok` can waive a finding only when
all affected uses are experimental and the finding is neither a stability
demotion nor a persisted-event change. The gate conservatively protects
session event schema changes as persisted unless proven otherwise. In the
[session event containers](0014-event-envelope-persistence-and-stability.md),
the gate can match `oneOf` branches by distinct, directly declared,
required string discriminators on objects. It compares retained branches
independently and accepts new disjoint tags. Index changes are blocked
if a JSON Pointer addresses any branch or descendant in that union.
Only directly pinned ephemeral branches can qualify for an experimental
waiver. Edits to shared schemas or subtrees containing a reference
target remain protected, including targets in either revision.
CLI users can supply
`--waive-experimental`, `--labels` or `GITHUB_PR_LABELS`; `--as-of` controls
the deprecation clock for reproducibility.

### Generated goldens and CI

Commit the canonical generated G# files under
[`src/Galaxy.Contracts/Generated/`](../../src/Galaxy.Contracts/Generated/).
`Galaxy.SchemaGen golden --check` generates in memory and compares the files
byte-for-byte, including UTF-8 and LF; `golden --update` regenerates them
and removes stale `.g.gs` files. Never hand-edit them.
[`Galaxy.Contracts.gsproj`](../../src/Galaxy.Contracts/Galaxy.Contracts.gsproj)
compiles its isolated `obj/` outputs, not the golden copies.

[CI](../../.github/workflows/ci.yml) runs `lint`, Git-only `compat` and
`golden --check` in a lightweight job for contract, generator, golden or
related toolchain changes. PRs compare to their merge base. CI reads the PR
event's label array with case-sensitive membership, and label-only events
recheck the gate without canceling or rerunning the product matrix. Main
pushes compare to the prior commit from the event, fetching it if needed
and failing if it cannot be loaded. A push without a prior SHA can use
`HEAD^`. Tags compare to the previous reachable release tag, and dispatches
to `HEAD^` when available. Non-PR
runs waive experimental findings so reviewed breaks do not fail again;
stable and persisted findings still block.

## Alternatives considered

- **Infer compatibility by composing and matching union arms.** Rejected:
  pairwise comparisons can miss interactions, and definition de-duplication
  can discard stricter callers.
- **Trust the generated diff alone.** Rejected: some validation constraints
  change without changing generated code.
- **Compile committed outputs directly.** Rejected: isolated build
  generation avoids races and keeps schema inputs authoritative.

## Consequences

- An unproved edit can block even if it is semantically safe. Extend the
  proof rules with focused tests rather than broadening the waiver.
- The persisted rename check verifies schema evidence, not deployed writers
  or readers. Deliver dual-writing and verify old records when applying a
  rename. Review authored dates; the gate checks the base annotation and
  evaluation date, not the commit that first introduced it.
- The gate does not broaden the
  [interim authoring profile](0037-conservative-string-literal-codegen.md)
  or add version-2 lint rules.
- [`CompatTests`](../../test/Galaxy.SchemaGen.Tests/CompatTests.gs) cover
  baseline isolation, directional proofs, persisted renames, scoped
  stability and fail-closed edits.

## Update (2026-12-29): Widening proofs respect use-site polarity

The persisted proofs that accept a widened definition, such as an open object
alternative that now admits an optional `null`, assume that widening a
subschema widens every schema that uses it. That holds only at monotone use
sites. Under `not`, a widened definition makes the enclosing schema reject
records it used to accept (#441).

The gate now records, for each revision, every schema reachable from a
restrictive use site, through inline children and resolved references.
A definition or subschema with a restrictive use in either revision accepts
only effectively identical edits (annotations aside). Inclusion proofs,
optional-property additions and dual-write relaxations are not applied.

| Keyword | Polarity of its subschemas |
| --- | --- |
| `properties`, `patternProperties`, `additionalProperties`, `items`, `prefixItems`, `additionalItems`, `unevaluatedItems`, `unevaluatedProperties`, `allOf`, `anyOf`, `then`, `else` | Monotone for validation: each applies its subschema as a conjunct or disjunct, so widening it can only accept more. This does not cover annotations; see the `unevaluated*` row. |
| `dependentSchemas`, schema-valued `dependencies` | Monotone: the condition is the presence of a property, not the subschema's outcome. |
| `propertyNames` | Monotone: every name must match, so a wider schema admits more names. |
| `contains` | Monotone without `maxContains`. With `maxContains`, a wider subschema matches more items and can exceed the bound, so it is restrictive. |
| `oneOf` | Restrictive: widening one arm can make a value match two arms. It is monotone only when it has one arm, or when the `oneOf` schema or every arm (through plain references) declares `type: "object"` and every arm declares a distinct string `const` for a property that the arm, an `allOf` member of the arm or the `oneOf` schema requires. Then at most one arm can match, and `oneOf` behaves as `anyOf`. Without the object type, non-object values ignore `required` and `properties`, so the tags do not separate the arms. The check accepts only the literal string `type: "object"` on the `oneOf` schema or on the arm itself. An array `type` such as `["object"]`, or an object type declared only through `allOf`, is not recognized, so such unions stay restrictive. This is stricter than necessary but fails closed. |
| `not` | Restrictive: it inverts the result. Nested negations are not treated as cancelling. |
| `if` | Restrictive: its result selects `then` or `else`. |
| `unevaluatedProperties` or `unevaluatedItems`, its owner and siblings | Restrictive: every other subschema and reference target of that schema feeds annotations to the `unevaluated*` keyword, and so do the owner's own keywords, such as its `properties` and `additionalProperties`. An edit that is wider or identical for validation can evaluate fewer properties or items. For example, `{"type":"object","additionalProperties":true}` to `{"type":"object"}` under `{"allOf":[X],"unevaluatedProperties":false}` rejects `{"a":1}`. So does `{"type":"object","additionalProperties":true,"unevaluatedProperties":false}` to the same schema without `additionalProperties`. At a restrictive site, and on any node where either revision declares `unevaluated*`, adding or removing `additionalProperties: true` is therefore a change, not a no-op, and the node accepts only effectively identical edits. |
| Any other keyword that contains a schema | Restrictive until a rule proves it monotone. |

Definitions are polarity roots, so an unreferenced definition that applies
`not` to another definition still protects it. Discriminated item and
public-item inclusion proofs apply the same rule to each arm.
[`CompatTests`](../../test/Galaxy.SchemaGen.Tests/CompatTests.gs) cover each
restrictive keyword, the monotone sites that keep the proof, `unevaluated*`
siblings reached through `allOf`, `if` and `$ref`, a definition or inline
property that declares `unevaluated*` itself, an `if` reached through a
reference chain, and widened public-item and discriminated-arm targets under
`not`.

Production schemas use no `unevaluated*` keywords. Every persisted `oneOf`
union (session events and message attachments) declares `type: "object"`, so
it stays monotone.
