# ADR-0014: Event Envelope, Persistence and Stability

- **Status:** Accepted
- **Date:** 2026-12-17

## Context

The session log interleaves public events and internal receipts. A public
parent chain must survive dropped ephemeral events and redundant prompts.
Readers also need to accept historical timestamps and UUIDs that a current
writer would never emit. SDK stability and persistence are separate promises
(03 §4.1–§4.4, 03 §10.7, and 02 §5.6).

## Decision

Use the generated `SessionEventEnvelope` in Core rather than maintaining a
parallel wire model. This extends the Tier 2 dependency list of
[ADR-0001](0001-dotnet-11-and-gsharp-toolchain.md) to include the Tier 1
`Galaxy.Contracts` library alongside `Galaxy.Base`. No leaf or generator
assembly is referenced by Core.

### Wire contract

In [the schema](../../schema/session-events.schema.json), `SessionEventEnvelope`
retains the open raw `data` slot for forward compatibility. The new
`SessionEventWriterEnvelope` definition describes the same members with
writer-only constraints (object payload, canonical ID and timestamp, and
reserved names). Keep the common members in sync; the Release tests check
that their wire types agree. A standalone validator avoids adding a
reference with validation siblings to the existing envelope's use sites.
The old document root and envelope assertions stay intact;
only optional `checkpoint` is added to the existing envelope. This avoids
tightening a persisted schema or changing its authored field order.
Payload owners add discriminated branches when they can declare the persisted
shape. Do not reserve a payload with a generic object placeholder: adding
required members or introducing an attachment union later would break the
[compatibility gate](0011-schema-compat-and-golden-gates.md). Lint supports
reviewing authored case markers; generation of event choices remains gated
by the [interim profile](0037-conservative-string-literal-codegen.md).

The generated envelope uses the live writer order: `type`, `data`, optional
`ephemeral` and `agentId`, `id`, `timestamp`, `parentId`. `checkpoint` is
only for the prefix of a rotated head. `galaxyArchive`, `galaxyTranscript`
and `galaxyTrajectory` are reserved at the top level. Root `user.message`
continuation and request-attribution state belongs to a private side channel,
not the generated public DTO.

### Classification

[EventProtocolV1](../../tools/Galaxy.SchemaGen/EventProtocolV1.gs) records the
stable set, experimental field and variant exceptions, internal names and
always-ephemeral pins, including names whose payloads are not authored yet.
[EventCatalog](../../tools/Galaxy.SchemaGen/EventCatalog.gs) resolves map and
envelope declarations for both lint and generation:

- A public event requires `stability: "stable"` exactly when listed, otherwise
  `"experimental"`. Listed experimental members of stable types require
  `x-stability: "experimental"` as soon as they appear.
- A receipt has `visibility: "internal"`, no stability and no public union case.
  Compatibility treats internal declarations as experimental, without
  weakening their persistence guarantees or the protection of shared
  definitions. Experimental breaks can be waived only when an event branch
  is proven to be always ephemeral and not shared with a persisted use.
  Stable declarations cannot be demoted, and persisted breaks cannot be
  waived. Optional additions remain additive; a required persisted field
  rename must dual-write, with the replacement optional.
- A pinned envelope requires `ephemeral` with `const: true`. A payload field
  of the same name is unrelated. New pins and receipts join the generated
  persistence lookup. Emission-site overrides do not become schema pins.

Lint evaluates each branch together with the enclosing envelope's unconditional
rules. It checks stability markers on directly discriminated payloads and on
choice arms, including fields inherited from beside the choice.

### Per-log state

Call [EventEnvelopeWriter](../../src/Galaxy.Runtime.Core/Events/EventEnvelopeWriter.gs)
in session order with an injected clock. Validate pre-minted lowercase UUIDv4
IDs or mint new ones, and stamp UTC milliseconds. Only public durable events
advance the parent. An admitted bridge event takes its identity, time and
parent from the receiving log, never the child log.
Only the bridge-durable allowlist can retain a child's durability. Events
pinned ephemeral by the schema, including `tool.shell_output` and
`session.usage_info`, do not belong on that allowlist.

Pass admitted envelopes or copies that retain their admission identity to
`PrepareForPersistence` in order. It returns no record
for ephemeral events or a repeat of the last persisted prompt bytes in the
same `(agentId, role, name)` slot. If a slot string cannot be decoded, persist
the original payload without deduplication. A SHA-256 fingerprint avoids retaining
prompt bodies. An occurrence's first preparation fixes its prompt fingerprint
and slot. An identical retry reuses that decision; changing the prompt bytes
or slot on retry throws without updating the dedup index. Each omission
updates the parent link for that emission
occurrence, not for the UUID. Queued children of the omitted occurrence
use the resolved durable parent; children of a later occurrence that
reuses the UUID keep their own parent. Live envelopes are not mutated.
After 1,024 omissions, persist further prompts rather than dropping a needed link.

[EventEnvelopeReader](../../src/Galaxy.Runtime.Core/Events/EventEnvelopeReader.gs)
validates raw JSON before DTO defaults can erase the difference between a
missing and a null `parentId`. It checks calendar dates and explicit offsets
without rounding fractional seconds, accepts either UUID case and any
version, and normalizes an empty agent ID to absent. Invalid records return a
reason and never enter the cursor index. A repeat marks IDs non-unique but
returns the first valid record's position.

## Alternatives Considered

- A single strict writer/reader parser rejects valid historical logs.
- Inferring visibility from name prefixes misclassifies public and internal
  events in the same namespace. Inferring durability from stability would
  drop experimental records that must survive replay.

## Consequences

Core uses generated metadata and raw JSON without reflection. Reader cursor
storage scales with distinct IDs. Durable admission assumes ordered calls;
atomic append, recovery, public delivery filtering, per-payload validation
and bridge admission remain
separate responsibilities. The [envelope tests](../../test/Galaxy.Base.Tests/EventEnvelopeTests.gs)
and [lint fixtures](../../test/Galaxy.SchemaGen.Tests/EventLintTests.gs) cover
these boundaries. Compatibility still rejects unproved composed edits; it
does not infer an ephemeral waiver from an opaque or referenced pin.
Only the recognized tagged event unions seed each branch with its declared
stability; other compositions and incoming references still use the
strictest applicable stability. An opaque incoming use blocks the tagged
union shortcut. A newly declared branch property cannot narrow the
enclosing envelope's existing rule for that property, including inside
nested objects. If composition hides the effective rule, the gate rejects
the addition unless it can prove that the new rule is unconstrained.
