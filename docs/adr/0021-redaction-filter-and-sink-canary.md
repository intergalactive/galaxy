# ADR-0021: Redaction Filter and Sink Canary

- **Status:** Accepted
- **Date:** 2026-12-17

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

- Disposable leases remove only their own registration. The injected
  `TimeProvider` controls absolute expiry. Rotation evicts the oldest of 16 live
  leases **per provider**. Disposing an evicted lease cannot remove a newer one.
- `AddClientValues` ignores empty strings, checks 8,192 UTF-8 bytes per value,
  and commits the entire batch under one lock only if it fits the 1,024-value
  process quota. `false` means reject the call (`-32602` at the RPC boundary).
  There is no connection-owned lease for these values.
- Registration changes invalidate a cached [prefix index](../../src/Galaxy.Base/Redaction/PrefixIndex.gs).
  A scan takes a snapshot under the registry lock and scans outside it. Raw
  strings, standard padded Base64 of UTF-8 bytes, and JSON escapes (default
  and relaxed `JsonEncodedText`) share the index. Matches are ordinal.
- An Aho-Corasick automaton routes literal anchors and token signatures in
  one forward pass. Failure links retain suffix matches. A 24-character
  registration anchor bounds trie size; candidate comparisons check the
  complete value. ASCII case folding is for routing; case-sensitive shapes
  are rechecked. [Validators](../../src/Galaxy.Base/Redaction/TokenPatterns.gs)
  use explicit character tests, without reflection or a backtracking engine.
  Overlapping ranges are merged, including matches found out of order because
  a signature sits inside a key.
- The [stream](../../src/Galaxy.Base/Redaction/StreamingRedactor.gs) processes
  bounded blocks, retaining at least the longest encoded registration or 160
  characters for fixed formats. Open variable-length credentials carry lexical
  state and the already masked overlap, not an unbounded string. `Flush`,
  `Complete` and `Dispose` are terminal and leave the destination open.
- [JSON](../../src/Galaxy.Base/Redaction/JsonRedactor.gs) is traversed with
  `JsonDocument` and `Utf8JsonWriter`. Only string values are filtered, not
  property names. Text scans buffer at most 4,096 matches before failing
  closed. Each outer JSON string shares a budget with its encoded JSON
  descendants. The ninth encoded document or match 4,097 replaces that outer
  string with the marker without losing siblings. Ordinary object/array
  nesting is not encoded-string nesting. Skip binary `data` (including
  `session.binary_asset`, inline images and resources), base64 archive-file
  `content`, explicit Base64 fields and caller-declared binary field names.
  Do not infer binary data from a string's alphabet.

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
after the sink runs. The helper rejects raw, Base64 and JSON-escaped leaks
without printing the value, then disposes its registration even on failure.
Unknown formats still need explicit registration. The [benchmark](../../bench/README.md#hot-paths)
records latency and throughput for 1 MiB against 100 registrations; it is
report-only, not a performance gate.
