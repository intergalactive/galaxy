# ADR-0021: Redaction Filter and Sink Canary

- **Status:** Accepted
- **Date:** 2026-12-18

## Context

Logs, streams, event mirrors, recordings and exports must not expose credentials.
Callers may produce small chunks or JSON documents encoded inside JSON strings.
Scanning one regex over the entire output for each family scales poorly, and
redacting every byte field damages binary assets.

## Decision

`ProcessScope` owns one internal [filter](../../src/Galaxy.Base/Redaction/RedactionFilter.gs).
Engines in the process share it. Public Core exposure does not change. Register
each obtained secret before use; do not put secrets in events in the first place.
The filter provides `Redact`, `CreateStream` and `RedactJson` and no readback API.
The marker is exactly `******`.

- Disposable leases remove only their own registration. Sample the injected
  `TimeProvider` and prune expired leases under the registry lock before
  admitting a key. Rotation holds 16 **distinct live values per provider**.
  Registering the same value refreshes its position, with independent expiry
  and disposal for each lease. Evicting the oldest value retires all its leases.
- `AddClientValues` ignores empty strings, checks 8,192 UTF-8 bytes per value,
  and commits the entire batch under one lock only if the total fits the
  1,024-value process quota. `false` means reject the call (`-32602` at the
  RPC boundary). There is no connection-owned lease. These caps apply
  only to client-added values, not to disposable registrations.
- Process-lifetime client registrations and disposable registrations (including
  provider rotations) use separate immutable indexes.
  A scan captures both sets at one registry instant. On a cache miss the
  registry captures the source entries under its lock and compiles outside it.
  Matches are ordinal. Disposable indexes compile raw, standard padded
  Base64 of UTF-8 bytes, and default and relaxed `JsonEncodedText` forms.
- The [client index](../../src/Galaxy.Base/Redaction/ClientMatcher.gs) compiles
  raw and standard padded Base64 spellings into compact Aho-Corasick shards.
  Each state uses 10 array bytes: a packed failure link and branch flags,
  a UTF-16 label and depth, and a 16-bit terminal link. The first child is
  implicit; only branching states have a sorted child list. Failure links
  find the longest suffix without testing every registered length. A scan
  does amortized linear transition work per shard, including on misses.
  The longest eligible hit at each end preserves the union of overlaps.
  The raw scan is supplemented by at most two decoded alignments, each
  with one automaton state per shard. The primary decodes from the start;
  when it consumes a backslash pair, an alternate can start on the second
  backslash to cover the opposite parity. A surrogate pair decodes into
  two UTF-16 units. A decoded backslash never opens another escape.
  Malformed escapes break only the affected alignment.
- This is an interim rule pending [intergalactive/galaxy#106](https://github.com/intergalactive/galaxy/issues/106).
  An escaped spelling is matched exactly when its alignment agrees for its
  whole span with either the canonical left-to-right JSON escape parse of
  the source or the odd-parity alternate anchored at the most recent
  backslash run. Raw and Base64 matching are unchanged. There are two
  known gaps:
  1. A spelling starts inside another escape's hex digits. For example,
     registering `41private` followed by a newline does not redact the
     embedded spelling in `\u0041private\n`.
  2. A spelling starts on the odd alignment of an earlier backslash run,
     and a later run within that spelling re-anchors the alternate before
     it can finish matching.

  The filter does not mask a speculative range. Keeping only two decoded
  alignments bounds transition work by a constant per source character per
  shard (amortized), even when many discarded starts would have remained
  candidates.
- Full blocks of 128 registrations are shared permanently. Only the unfinished
  block uses power-of-two shards that merge on additions; at most 14 shards
  are live in one snapshot. Provider changes do not rebuild them. At the
  full quota, the state bound is `1,024 × (8,192 + 10,924) + 8` =
  19,574,792 states, or 195,747,920 array bytes (186.68 MiB), without any
  prefix sharing. Original values can add 16 MiB of UTF-16 data. One builder
  can overlap up to 127 older registrations in the unfinished block, plus
  temporary encodings. The resulting roughly 230 MiB of payload is an
  estimate, not a measured live-heap or RSS peak; it excludes small branch,
  terminal, and checkpoint metadata. Independently held
  in-flight snapshots can retain older shard arrays until their scans return.
- [Aho-Corasick states](../../src/Galaxy.Base/Redaction/PrefixIndex.gs)
  advance forward for disposable literals and
  ASCII-folded token signatures. Failure links preserve the
  longest matching suffix. No bucket of registrations is compared at a
  shared prefix; only branching trie nodes allocate a dictionary. States
  grow in pages rather than copying the full backing array. ASCII case
  folding is for routing; case-sensitive shapes are rechecked. Fixed token
  boundaries can be confirmed by an immediately adjacent valid token.
  Streams hold unresolved chains back until the terminal boundary can be
  checked. Spaces after an argument introducer and JWTs missing a nonempty
  third segment do not by themselves confirm a boundary. To bound buffering,
  text and streams fail closed once a fixed-token chain or an unconfirmed
  argument reaches 4,096 characters. A sealed argument can continue with
  lexical state alone; a short rejected argument cannot confirm the chain.
  Quoted passwords support backslash and doubled-quote escaping.
  [Validators](../../src/Galaxy.Base/Redaction/TokenPatterns.gs)
  apply anchored, non-backtracking regexes to bounded candidate bodies, not
  to the whole input, and carry explicit lexical state for open arguments.
  The regexes are AOT-safe and do not request runtime code generation.
  JWT candidates reuse scanned segment boundaries. Headers in different
  segments can extend the mask; duplicate headers in one segment do not
  rescan that segment. Nested passwords can extend the mask with different
  quote delimiters or when a doubled-quote run closes the inner and outer
  arguments at different positions. A nested run is skipped only when its
  closing boundary is already covered by the same quote mode.
  Overlapping ranges are merged, including matches found out of order because
  a signature sits inside a key.
- The [stream](../../src/Galaxy.Base/Redaction/StreamingRedactor.gs) advances
  literal cursors as text is accepted. A literal is protected by the snapshot
  at its first character, even when it finishes after disposal, expiry or
  eviction. A retired disposable cursor follows only candidates that started
  before retirement and is dropped as soon as none remain. Client cursors
  keep scalar state per shard and share up to two decoded position histories,
  each sized by the longest compiled spelling (at most 10,924 code units
  before rounding).
  Merges map a live state through a surviving spelling and replay at most
  127 units from its nearest checkpoint, without retaining an old automaton.
  Activation offsets reject starts before registration, including mid-escape;
  cached deadline blocks skip groups of ineligible terminal suffixes.
  Buffered text covers only live disposable and client prefixes (mapped
  back to source offsets across both alignments), incomplete escapes,
  unresolved token chains and arguments, and at least 192 characters of
  lookahead. Open variable-length
  credentials carry lexical state and the already masked overlap, not an
  unbounded string. Equivalent lexical states at the same resume offset are
  coalesced, including JWT segment state, quote and escape state, and
  arguments waiting for their first character. SAS query checks use the
  original character before the retained window and recognize input start
  only at offset zero. `Flush`, `Complete` and
  `Dispose` are terminal and leave the destination open.
- [JSON](../../src/Galaxy.Base/Redaction/JsonRedactor.gs) is traversed with
  `JsonDocument` and `Utf8JsonWriter`. Only string values are filtered, not
  property names. Text scans buffer at most 4,096 matches before failing
  closed. Each outer JSON string shares a budget with its encoded JSON
  descendants. The ninth encoded document or match 4,097 replaces that outer
  string with the marker without losing siblings. Ordinary object/array
  nesting is not encoded-string nesting. Both serialized text and decoded
  leaves are checked, independently of how a serializer spelled an escape.
  An unrewritable raw match (including one touching a delimiter or any
  character of a JSON escape) or an embedded document beyond the parser's
  nesting limit masks the owning
  string rather than falling back to literal scanning.
- All strings are scanned by default. Only a trusted producer can authorize
  exact [JSON Pointer](https://www.rfc-editor.org/rfc/rfc6901) paths through
  `trustedBase64Paths`. For an export, the producer identifies the nested
  `data` of a `session.binary_asset` (`/data/data`) and the `content` of a
  `file` record only when it was written as base64 (`/content`). An image
  attachment producer can similarly mark its typed byte field. Never derive
  exemptions from untrusted property names or sibling metadata. Trust does
  not propagate into a JSON document embedded as text.

### Public key formats

The following shapes were checked against Microsoft Security Utilities
[`CompiledHighPerformancePattern.Generated.cs`](https://github.com/microsoft/security-utilities/blob/0a3df267d62030a6eb89acc913a9a0a4c8b709bc/src/Microsoft.Security.Utilities.Core/CompiledHighPerformancePattern.Generated.cs)
and [`IdentifiableMetadata.cs`](https://github.com/microsoft/security-utilities/blob/0a3df267d62030a6eb89acc913a9a0a4c8b709bc/src/Microsoft.Security.Utilities.Core/IdentifiableMetadata.cs).
Offsets are zero-based. `B` is standard Base64 without padding, `U` is
Base64url without padding, `A` is ASCII alphanumeric, `R` is URL-unreserved.
The suffix follows the signature. This checks shape, not checksum or validity;
false positives are preferable to releasing a plausible secret.

| Family | Leading characters | Signature | Suffix |
| --- | --- | --- | --- |
| Entra client secret | `R{3}` | `7Q~` / `8Q~` | `R{31}` / `R{34}` respectively |
| API Management, Cosmos DB, Storage, Batch, ML classic | `B{76}` | `APIM`, `ACDb`, `+ASt`, `+ABa`, `+AMC` | `B{5}[AQgw]==` |
| Functions | `U{44}` | `AzFu` | `U{5}[AQgw]==` |
| Search | `A{42}` | `AzSe` | `[A-D]A{5}` |
| Container Registry | `B{42}` | `+ACR` | `[A-D]B{5}` |
| Redis, IoT, Service Bus, Event Hubs, Relay, Event Grid | `B{33}` | `AzCa`, `AIoT`, `+ASb`, `+AEh`, `+ARm`, `AZEG` | `[A-P]B{5}=` |
| Common annotated keys | `A{52}` | `JQQJ` | `9[9DH]A[A-L]A{16}[a-zA-Z]A{7}` plus optional `A{2}==` |

The common annotated shape covers [App Configuration `AZAC`, Communication
Services `AZCS`, and AI/OpenAI `ACOG`](https://github.com/microsoft/security-utilities/blob/0a3df267d62030a6eb89acc913a9a0a4c8b709bc/src/Microsoft.Security.Utilities.Core/LegacyCaskProviderSignatures.cs).
For [SAS](https://github.com/microsoft/security-utilities/blob/0a3df267d62030a6eb89acc913a9a0a4c8b709bc/src/Microsoft.Security.Utilities.Core/PotentialSecurityKeys/SEC101_060_LooseSasSecret.cs),
recognize `sig=` and `dsas_secret=` at query boundaries with 43–129 Base64
or percent characters and an `=` or `%3D` terminator. The Microsoft table
also supplies NuGet `oy2` and npm `npm_` shapes. The [pattern tests](../../test/Galaxy.Base.Tests/Redaction/PatternTests.gs)
cover these families, JWT headers, bearer and password arguments, GitHub
tokens, registry signatures and `galaxyrd_` plus 32 unpadded Base64url bytes.

## Alternatives Considered

Per-pattern full scans multiply the cost of ordinary output. Per-chunk
replacement misses split secrets. Buffering a complete stream has unbounded
memory cost. Treating all `data` or `content` as binary misses ordinary text.

## Consequences

Each new sink adds a test using [RedactionCanary.AssertSink](../../test/Galaxy.Testing.Common/RedactionCanary.gs).
Its callback receives a unique registered value and returns captured output
after the sink runs. The helper rejects missing or empty captures, JSON
that exceeds the inspection depth, and raw, Base64 and JSON-escaped leaks,
including alternate escapes in decoded JSON and JSONL values or property names, without
printing the value. It disposes its registration even on failure.
Unknown formats still need explicit registration. The [benchmark](../../bench/README.md#hot-paths)
records latency and throughput for 1 MiB against 100 registrations and
1,024 shared-prefix near misses. Both are opt-in and report-only, not CI
performance gates.

## 2026-12-20 amendment: Two decoded rounds

[Issue #106](https://github.com/intergalactive/galaxy/issues/106) replaces the
interim alignment rule above. Keep the 8 KiB per-value and 1,024 client-value
caps, with no spelling budget. Match all registered values (including
environment values, expiring provider tokens, rotating keys, client values
and export `redactValues`) raw and as standard UTF-8 Base64 at every offset.
Disposable indexes may still match their extra literal escape spellings.

Scan two canonical views: read the full text left to right as a JSON string
body, then decode that result once more. Both rounds recognize the JSON short
escapes and `\uXXXX` with either hex case. A surrogate pair is represented by
its two adjacent UTF-16 code units. Malformed or unfinished escapes pass
through as written. A match in either round masks its original source span,
including when it mixes short escapes, Unicode escapes and literal text.
Round two carries source offsets forward from round one; neither round needs
to materialize the decoded text. Streams preserve decoder state across writes
and apply activation, expiry and retirement at the first source character.
The client index is unchanged. For client values alone the two scan histories
use at most 320 KiB of array payload after rounding, with one source offset and
one UTF-16 code unit per slot. A live prefix holds at most 36 source code units
per decoded unit (six per round), apart from incomplete escapes and the
existing stream lookahead.

For complete text without backslashes, both decoded views equal the source.
Scan only the raw and Base64 index in that case, with the same match budget.
Do not apply this shortcut to individual stream writes: later text may extend
a decoded match that starts in an earlier chunk.

No match is required when the spelling starts inside another escape (for
example `41private` plus a newline within `\u0041private\n`), or when decoding
would require more than two rounds. Extra matches are allowed. JSON still
checks individual string values, with the existing depth-eight and match
limits. A match in either decoded round that touches an embedded document's
structural syntax masks the owning string, while a leaf-local match can be
rewritten in that leaf. A decoded rewrite must also account for matches in
the original serialized string body before re-encoding normalizes its escapes.

## 2026-12-24 Update: Preserve opaque names in event payloads

Structure-preserving redaction writes the payload into one UTF-8 buffer.
`Utf8JsonWriter` cannot emit a property name containing an escaped lone UTF-16
surrogate, so this path writes the object and array delimiters directly.
It preserves the original spelling of an opaque name after checking both its
serialized spelling and its decoded UTF-16 code units for registered secrets.
Other names keep their normal encoding and safety checks, and string values
still use the existing redaction rules. Objects and arrays never buffer or
re-serialize their descendants, including when opaque names occur at several
levels while event emission holds the session write lock.

## 2026-12-29 amendment: Account for original matches by decoded value

[Issue #210](https://github.com/intergalactive/galaxy/issues/210) refines how a
decoded rewrite accounts for original-serialization matches. The rewrite of an
embedded document is compact, so comparing it with the source-masked text as a
string masked every pretty-printed document. Instead, when the strings differ,
both are parsed (with `Limits.MaxJsonNestingDepth`) together with the decoded
original and walked in order. Structure and member order, including duplicate
names, must agree. A string or name the source scan changed must have the same
decoded value in the rewrite, recursing into an embedded document within the
depth-eight limit. Strings the source scan left alone may be masked further.
Anything else, including a parse failure or a match in a property name that the
rewrite keeps, still masks the owning string.
