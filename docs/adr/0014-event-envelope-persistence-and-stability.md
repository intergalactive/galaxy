# ADR-0014: Event Envelope, Persistence and Stability

- **Status:** Accepted
- **Date:** 2026-12-17

## Context

The session log interleaves public events and internal receipts. A public
parent chain must survive dropped ephemeral events and redundant prompts.
Readers also need to accept historical timestamps and UUIDs that a current
writer would never emit. SDK stability and persistence are separate promises.

## Decision

Use the generated `SessionEventEnvelope` in Core rather than maintaining a
parallel wire model. This extends the Tier 2 dependency list of
[ADR-0001](0001-dotnet-11-and-gsharp-toolchain.md) to include the Tier 1
`Galaxy.Contracts` library alongside `Galaxy.Base`. No leaf or generator
assembly is referenced by Core.

### Wire contract

In [the schema](../../schema/session-events.schema.json), `SessionEventEnvelope`
retains the open raw `data` slot for forward compatibility. The schema root
adds the writer constraints (object payload, canonical ID and timestamp).
Payload owners add discriminated branches when they can declare the persisted
shape. Do not reserve a payload with a generic object placeholder: adding
required members or introducing an attachment union later would break the
[compatibility gate](0011-schema-compat-and-golden-gates.md). Until then,
exercise typed variants in the [generator fixture](../../test/Fixtures/GeneratedContracts/).

The schema property order is the live writer order: `type`, `data`, optional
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
  Compatibility treats internal branches and their private definitions as
  experimental. Only always-ephemeral changes can be waived with
  `schema-break-ok`; persisted receipt changes remain non-waivable.
- A pinned envelope requires `ephemeral` with `const: true`. A payload field
  of the same name is unrelated. New pins and receipts join the generated
  persistence lookup. Emission-site overrides do not become schema pins.

### Per-log state

Call [EventEnvelopeWriter](../../src/Galaxy.Runtime.Core/Events/EventEnvelopeWriter.gs)
in session order with an injected clock. Validate pre-minted lowercase UUIDv4
IDs or mint new ones, and stamp UTC milliseconds. Only public durable events
advance the parent. An admitted bridge event takes its identity, time and
parent from the receiving log, never the child log.

Pass live envelopes to `PrepareForPersistence` in order. It returns no record
for ephemeral events or a repeat of the last persisted prompt bytes in the
same `(agentId, role, name)` slot. A SHA-256 fingerprint avoids retaining
prompt bodies. Each omitted ID points directly to its resolved parent, so a
queued child needs one lookup and its live envelope is not mutated. After
1,024 links, persist further prompts rather than evicting a needed link.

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
atomic append, recovery, per-payload validation and bridge admission remain
separate responsibilities. The [envelope tests](../../test/Galaxy.Base.Tests/EventEnvelopeTests.gs)
and [lint fixtures](../../test/Galaxy.SchemaGen.Tests/EventLintTests.gs) cover
these boundaries.
