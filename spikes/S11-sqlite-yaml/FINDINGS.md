# S11: SQLite and YAML in the NativeAOT RPC Executable — Findings

- **Spike:** S11 (`P00.05`)
- **Date (UTC):** 2026-12-17
- **Toolchain:** `.NET SDK 11.0.101` (Runtime `11.0.1`), `Gsharp.NET.Sdk 0.6.85` (`gsc` + `gsgen`)
- **Local Verification Target:** `linux-x64` (JIT Release + NativeAOT Release `PublishAot=true`, `TrimMode=full`; plus Debug + `GalaxyTestHooks=true` JIT & NativeAOT for deterministic clock-driven `sqlite3_interrupt` tests)
- **CI Verdict Status:** `go` — verified across all 8 native matrix targets in CI run [50111295868](https://github.com/intergalactive/galaxy/actions/runs/50111295868); see [VERDICT.md](VERDICT.md).

## 1. Bundled Native `e_sqlite3` 8-RID Package Audit

### Resolved NuGet Graph (`Microsoft.Data.Sqlite 11.0.1`)

Direct inspection of the restored `.nupkg` archives resolved by `Microsoft.Data.Sqlite 11.0.1` revealed an important `SQLitePCLRaw 3.x` packaging change:

| Package | Version | `.nupkg` Size (bytes) | `.nupkg` SHA-256 | Role |
| --- | --- | ---: | --- | --- |
| `Microsoft.Data.Sqlite` | `11.0.1` | `30,379` | `7061ae6e93b5f89cec9570249b43f9e18bca5d767b53d03fd30110c6250bbead` | Meta-package depending on `Microsoft.Data.Sqlite.Core 11.0.1`, `SQLitePCLRaw.core 3.0.5`, `SQLitePCLRaw.bundle_e_sqlite3 3.0.5` |
| `Microsoft.Data.Sqlite.Core` | `11.0.1` | `119,749` | `4bfef7526e9dfbd6edca7a762e11de850127aebfee3ba39465694885328767c2` | Managed ADO.NET provider (`lib/net10.0/Microsoft.Data.Sqlite.dll`) |
| `SQLitePCLRaw.bundle_e_sqlite3` | `3.0.5` | `16,152` | `e325ce61a86bca381fbd35487264481e1c6a39663546fec82035fa661198c2a1` | Bundle depending on `SQLitePCLRaw.config.e_sqlite3 3.0.5` and **`SQLite 3.53.4`** |
| `SQLitePCLRaw.config.e_sqlite3` | `3.0.5` | `31,081` | `1c3908111a4a14e898839836bea9c4da390edc669b297c404de92422abee3ab1` | Batteries initializer depending on `SQLitePCLRaw.provider.e_sqlite3 3.0.5` |
| `SQLitePCLRaw.provider.e_sqlite3` | `3.0.5` | `78,260` | `10c6d3daac432bb382dda06c35e5f7ffcce3618792141bd91656527f06ef5b25` | `DllImport("e_sqlite3")` provider (`lib/net8.0/SQLitePCLRaw.provider.e_sqlite3.dll`) |
| **`SQLite`** *(successor to `SQLitePCLRaw.lib.e_sqlite3` in 3.x)* | **`3.53.4`** | **`27,531,643`** | **`5641eb58e88429fd73d09fc294bdaa610a6e99099f4141de912a5e4aa6d773ca`** | Native `e_sqlite3` shared libraries (SQLite `3.53.4`, Public Domain) for all platforms |

**Key finding on package naming:** Starting with `SQLitePCLRaw 3.0.x` (pulled transitively by `Microsoft.Data.Sqlite 11.0.1`), `SQLitePCLRaw.bundle_e_sqlite3` depends on the **`SQLite`** NuGet package (`3.53.4`, same SourceGear/Eric Sink `e_sqlite3` builds) rather than `SQLitePCLRaw.lib.e_sqlite3`. For completeness, we also audited `SQLitePCLRaw.lib.e_sqlite3 2.1.14` (`sha256: b7e9e18df72c812df2c4769b6ab685de0447f8080f39c5a28ab11145d79a36f0`) and `SQLitePCLRaw.lib.e_sqlite3 3.53.3` (`sha256: 72cb724779218e024833a21e2903c795a9e90c0bfa01520f27990c36413f32d4`). **All 8 Galaxy target RIDs are present in all three packages**, including `linux-musl-x64`, `linux-musl-arm64`, and `win-arm64`!

### Exact 8-RID Native Asset Inventory (`SQLite 3.53.4` `.nupkg`)

| Target RID | Present | Asset Path inside `sqlite.3.53.4.nupkg` | Size (bytes) | Asset SHA-256 |
| --- | :---: | --- | ---: | --- |
| `linux-x64` | Yes | `runtimes/linux-x64/native/libe_sqlite3.so` | `1,470,824` | `eddcd4aa561d5b8f252db77e8272e7d1aed96bcab9fda3f177ca542f916290bf` |
| `linux-arm64` | Yes | `runtimes/linux-arm64/native/libe_sqlite3.so` | `1,534,416` | `66436d4bd02b1b1c25b964a744b5230122bca6a5d006aa80add129ef892c273a` |
| **`linux-musl-x64`** | **Yes** | `runtimes/linux-musl-x64/native/libe_sqlite3.so` | `1,445,376` | `7d275542af8aac5a19f5a873da7cdadcc20c453fb52b7df57bd747e2f02ab92b` |
| **`linux-musl-arm64`** | **Yes** | `runtimes/linux-musl-arm64/native/libe_sqlite3.so` | `1,450,744` | `91e5ff240be8cdc24068c149754d3506dd3f7098cb0fd3d6606c4f0ce3b5fd42` |
| `osx-x64` | Yes | `runtimes/osx-x64/native/libe_sqlite3.dylib` | `1,724,472` | `20143ee08a1af0a510368e14109f512d7c7870481ba16937ae5733a415d0a201` |
| `osx-arm64` | Yes | `runtimes/osx-arm64/native/libe_sqlite3.dylib` | `1,696,624` | `2b27f45233818ae11d97016ca2a16dffcf63a53c46f60bcd52b342fc187b0c83` |
| `win-x64` | Yes | `runtimes/win-x64/native/e_sqlite3.dll` | `1,972,224` | `6ad8e149f8ce3ed3716402b4b3a2268ebbdc7b64391b5fafed747e03bb1b9418` |
| **`win-arm64`** | **Yes** | `runtimes/win-arm64/native/e_sqlite3.dll` | `1,816,064` | `a59c169757d12a8bfc30c1760b8dd1f04cf9519f3774bdee6a9b595469f22be6` |

*(Bonus note for future static linking if ever desired: `SQLitePCLRaw.lib.e_sqlite3 3.53.3` also ships `.a` static archives for Linux glibc and musl RIDs; standard `SQLite 3.53.4` ships shared libraries copied cleanly beside the NativeAOT binary by `dotnet publish`.)*

### Verified Runtime SQLite Capabilities (`e_sqlite3` `3.53.4`)

- `SELECT sqlite_version()` -> **`3.53.4`**.
- `PRAGMA compile_options` confirms `ENABLE_FTS5`, `ENABLE_FTS3`, `ENABLE_FTS4`, `ENABLE_RTREE`, `ENABLE_MATH_FUNCTIONS`, and **`THREADSAFE=1`** (Serialized mode, safe for cross-thread `sqlite3_interrupt`).
- **Connection settings:** Opening with `Pooling=False` guarantees `.db`, `.db-wal`, and `.db-shm` OS file handles are released immediately on `Dispose()` (avoiding Windows file-lock errors during cleanup/teardown). Every connection enforces `PRAGMA journal_mode = WAL`, `PRAGMA foreign_keys = ON`, and `PRAGMA busy_timeout = 5000` on open; all three read back exactly (`wal`, `1`, `5000`) on file-backed databases.
- **Clock-driven `SQLitePCL.raw.sqlite3_interrupt(conn.Handle)`:** Driven by `RuntimeClock.CreateForProcess()` / `ManualTimeProvider` via `ClockHookServer`. Executing `WITH RECURSIVE cnt(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM cnt WHERE x < 50000000) SELECT sum(x) FROM cnt` with a `5000 ms` deadline does not interrupt at `+4 s`, interrupts immediately upon advancing past `+5 s` with native `SQLite Error 9: 'interrupted'.` (`SqliteErrorCode == 9`), and leaves the **exact same `SqliteConnection`** 100% healthy for the immediately following `db.query`. Calling `raw.sqlite3_interrupt` under a lock synchronized with `MarkFinished()` ensures the native `sqlite3*` handle can never be interrupted after statement completion or during a subsequent query.

## 2. YAML NativeAOT Evaluation (`YamlDotNet 18.1.1` vs In-House `YamlNodeReader`)

### Empirical Probe: `YamlDotNet 18.1.1` (`sha256: dc52be6a4a23549776066157dd7ed926a985a79325714b6dfd054745265c44ea`)

We compiled and published controlled minimal probes on `linux-x64` under identical flags (`-c Release -r linux-x64 -p:PublishAot=true -p:TrimMode=full`, `ILLinkWarningLevel=5`, `ILLinkTreatWarningsAsErrors=true`, `IlcTreatWarningsAsErrors=true`, `TrimmerSingleWarn=false`, `IlcSingleWarn=false`, `TreatWarningsAsErrors=true`):

| Probe Variant | NativeAOT Executable Size (bytes) | Delta vs SQLite-Only | `IL2xxx`/`IL3xxx` Warnings | Key Observations |
| --- | ---: | ---: | ---: | --- |
| Minimal SQLite-only (`Microsoft.Data.Sqlite 11.0.1` + `Galaxy.Base`) | `3,023,368` | baseline | `0` | Clean trim & AOT link. |
| SQLite + `YamlDotNet 18.1.1` (`YamlDotNet.Core.Parser` only) | `4,109,448` | **`+1,086,080` (`+1.04 MiB`)** | `0` | Pulls in runtime `System.Text.RegularExpressions` interpreter. |
| SQLite + `YamlDotNet 18.1.1` (`YamlStream` + `YamlDotNet.Core.Parser`) | `4,147,016` | **`+1,123,648` (`+1.07 MiB`)** | `0` | Also expands aliases on `YamlStream.Load()`, still requiring `Parser` pass to capture alias line numbers and prevent alias-expansion bombs. |

Symbol analysis (`nm -S --size-sort` on the `.dbg` symbol file) pinpointed the exact cause of the **`+1.07 MiB`** NativeAOT bloat:
- `YamlDotNet`'s own scanner/parser/event code was only **`74,391` bytes (`72.6 KiB`)**.
- However, `YamlDotNet 18.1.1` pulls in the non-source-generated runtime **`System.Text.RegularExpressions`** engine (`514,553` bytes of `.text` symbols plus tables/metadata ≈ **`~1.0 MiB`**).
- In addition, `lib/net10.0/YamlDotNet.dll` (`307,712` bytes) carries **neither `IsTrimmable` nor `IsAotCompatible`** assembly attributes (and contains `[RequiresDynamicCode]` members in its reflection serializer surface), and `YamlStream.Load()` expands aliases by default.

### Decision & Recommendation for P03.23 and P04: In-House Trim/AOT-Safe `YamlNodeReader`

Because `YamlDotNet 18.1.1` adds **`+1.07 MiB`** of NativeAOT binary bloat under `TrimMode=full`, lacks `IsTrimmable`/`IsAotCompatible` annotations, introduces a third-party dependency, and requires a separate event pass anyway to prevent alias expansion and report alias line numbers, Spike S11 implements a **clean, zero-dependency, trim/AOT-safe in-house YAML node reader (`YamlNodeReader.gs`)** in G#.

- **Coverage:** Document markers (`---` / `...`), `%YAML`/`%TAG` directives, comments (full-line and inline while preserving `#` inside quotes, URLs, and block scalars), ordered block mappings, compact mappings inside sequences (`- key: value`), block sequences (including sequences aligned with mapping keys), multi-line flow sequences `[...]` and flow mappings `{...}`, plain / single-quoted (`''`) / double-quoted (full YAML 1.2 `\x`/`\u`/`\U` escapes and multiline folding) scalars, literal (`|`, `|-`, `|+`) and folded (`>`, `>-`, `>+`) block scalars with explicit indentation indicators (`1..9`), nesting depth cap (`64`), and single-pass detection of **every anchor (`&name`), alias (`*name`), and tag (`!tag` / `!!type` / `!<verbatim>`) with exact 1-based line numbers** (including mapping keys and flow items) **without ever expanding aliases** (immune to billion-laughs DoS by construction).
- **Document start:** Block mappings and block sequences must start on a later
  line than `---`. Inline scalars and flow collections still parse normally,
  including node properties.
- **Recommendation for P03.23 (Front Matter Reader) and P04 (Replay Recordings):** Adopt the **in-house `YamlNodeReader`** pattern in `Galaxy.Runtime.Core` / `Galaxy.Runtime`:
  - Saves **`~1.07 MiB`** of NativeAOT binary size when runtime `Regex` is not otherwise rooted (critical for S7 size budgets).
  - Keeps YAML parsing 100% `IsTrimmable=true`, `IsAotCompatible=true`, reflection-free (`JsonSerializerIsReflectionEnabledByDefault=false`), and zero-dependency.
  - Enforces front-matter security policy directly via `HasDisallowedFeatures` (`Anchors`, `Aliases`, `Tags` with exact 1-based line diagnostics).
  - *(Fallback note: if a future milestone requires exotic YAML 1.2 constructs such as explicit complex mapping keys `? [a, b]` AND `System.Text.RegularExpressions` is already linked into the production binary, `YamlDotNet.Core.Parser` — without `YamlStream` or `Deserializer` — was empirically verified to compile with 0 `IL2xxx`/`IL3xxx` warnings at only ~`75 KiB` marginal code cost.)*

## 3. Release `linux-x64` NativeAOT Binary Size & Delta over S2 (Input for S7)

Measured with `dotnet publish -c Release -r linux-x64 -p:PublishAot=true -p:TrimMode=full -p:GalaxyBuildRid=linux-x64` (0 warnings, 0 `IL2xxx`/`IL3xxx` diagnostics):

| Artifact | Size (bytes) | Size (MiB) | Notes |
| --- | ---: | ---: | --- |
| `Spike.S1.Transport` (S1 baseline) | `2,100,984` | `2.00 MiB` | Stdio `PipeReader`/`Channel` framing. |
| `Spike.S2.Json` (S2 baseline) | `3,541,840` | `3.38 MiB` | Adds `gsgen` `JsonSerializerContext`, `JsonNode`/`JsonObject`, strict JSON-RPC 2.0 server. |
| **`Spike.S11.SqliteYaml` (S11 executable only)** | **`4,197,928`** | **`4.00 MiB`** | Adds `Microsoft.Data.Sqlite 11.0.1` + `SQLitePCLRaw 3.0.5` + `RuntimeClock` + in-house `YamlNodeReader` + `gsgen` `SpikeS11JsonContext` (17 `.g.gs` files, `MaxDepth=512`). Separate `.dbg`: `8,506,784` bytes (`8.11 MiB`). |
| `libe_sqlite3.so` (bundled native sidecar, `SQLite 3.53.4`) | `1,470,824` | `1.40 MiB` | Copied beside executable automatically by `dotnet publish`. |
| **Total S11 deployed footprint (exe + `libe_sqlite3.so`)** | **`5,668,752`** | **`5.41 MiB`** | Complete self-contained NativeAOT runtime + SQLite engine. |
| **Delta (S2 -> S11, executable only)** | **`+656,088`** | **`+0.63 MiB`** | Managed SQLite ADO.NET + SQLitePCLRaw + in-house YAML reader + clock hook (`+640.7 KiB`). |
| **Delta (S2 -> S11, executable + `libe_sqlite3.so`)** | **`+2,126,912`** | **`+2.03 MiB`** | Total incremental footprint of SQLite + YAML over S2 for S7 budgeting (saving `~1.07 MiB` vs `YamlDotNet`). |

## 4. Test Results & JIT == NativeAOT Parity

- **CI 8-Target Native Matrix ([run 50111295868](https://github.com/intergalactive/galaxy/actions/runs/50111295868)):** **34 / 34 passed** on every native target (`linux-x64`, `linux-arm64`, `linux-musl-x64`, `linux-musl-arm64`, `osx-x64`, `osx-arm64`, `win-x64`, `win-arm64`), with 0 warnings, 0 errors, and 0 `IL2xxx`/`IL3xxx` diagnostics across all 4 builds (JIT Release, NativeAOT Release `TrimMode=full`, JIT Debug+`GalaxyTestHooks=true`, NativeAOT Debug+`GalaxyTestHooks=true`).
- **Post-Review Local `linux-x64` Suite (`Spike.S11.Tests`):** **63 / 63 passed** (0 failed, 0 skipped, 0 warnings, 0 errors, 0 `IL2xxx`/`IL3xxx` diagnostics):
  - `db.open` / `db.exec` / `db.query` round-trip (positional & named parameters, 64-bit integer bounds, float, null, text, plus `--db <path>` CLI persistence).
  - Exact pragma readback (`journal_mode = wal`, `foreign_keys = 1`, `busy_timeout = 5000`).
  - Foreign-key violation rejected cleanly (`SqliteErrorCode == 19`, `SqliteExtendedErrorCode == 787` `SQLITE_CONSTRAINT_FOREIGNKEY`) while keeping connection healthy; multi-statement batches consume every result set (`NextResult()`) and roll back dangling transactions left open by failed batches.
  - FTS5 virtual table + boolean `MATCH` (`bm25` ranking) and phrase `MATCH`.
  - Clock-driven `SQLitePCL.raw.sqlite3_interrupt(conn.Handle)` on `WITH RECURSIVE cnt(x) ... WHERE x < 50000000` driven by `ManualTimeProvider` via `ClockHookServer` (synchronized via test-hook execution-start marker): no premature interrupt at `+4 s`, clean native `SQLite Error 9` interrupt past `+5 s`, followed by successful query on the **exact same `SqliteConnection`**, clean timer disposal on fast queries, decoupled frame ingestion and FIFO DB execution preserving strict admission order while aborting active/queued `db.exec` and timed queries on fatal framing errors, bounded active/queued DB admission cap (`DefaultMaxPendingDbOperations = 32`, rejecting excess with `-32012` without blocking framing or `ping`), abortable stdout writes distinguishing fatal abort from clean-EOF reply draining, connection generation fencing across `db.open`, and synchronized `sqlite3_interrupt` cancellation/disposal for active recursive `db.exec` commands.
  - Pre-materialization `sqlite3_column_type`/`sqlite3_column_bytes` and JSON-escaped UTF-8 byte counting for 16 MiB response budget enforcement across cells, column names, and fallback string paths (rejecting both `SELECT zeroblob(200000000);` and `SELECT replace(hex(zeroblob(1500000)), '0', char(1));` without oversized managed/JSON allocations), `maxOutboundBodyBytes`-bounded fallback error encoding with admitted request-ID overhead reservation, strict `Int64` & finite `float64` parameter/result guards, `-32602` parameter binding translation across sync and timed paths, and JSON-RPC 2.0 notification dispatch without reply emission.
  - YAML fixtures (`inputs/yaml/front-matter.yaml` and `inputs/yaml/replay-recording.yaml`) match golden node trees under `goldens/yaml/*.expected.json`; `inputs/yaml/anchors-aliases-tags.yaml` reports all 3 anchors, 3 aliases, and 5 tags with exact 1-based line numbers; full regression coverage for flow mapping pairs inside flow sequences, strict closing `---` fences and whitespace-separated `...` document-end markers (`...#literal` plain scalar), syntactic quoted mapping-key lookahead without speculative escape decoding (`description: first\n  "C:\path"\n`), unescaped trailing whitespace trimming across multiline double- and single-quoted scalar folds while preserving explicit escapes, empty mapping keys (`: !custom value`), compact flow collections after `:` (`{items:[one]}` and `[items:[one]]`), O(N) 2,000-line multiline scanning, depth-60 DTO serialization (`MaxDepth = 512`), strict `\u`/`\U` scalar validation, EOF physical newline preservation on block scalars, enclosing indent on standalone block scalar headers, property-only sibling sequence items, rejection of unsupported explicit mapping keys (`? ...`), apostrophes inside flow plain scalars including internal whitespace (`[rock 'n roll, stop]`), and preserved intra-line whitespace.
  - YAML parsing caps physical lines (65,536), node/mapping-entry/feature records (32,768), and UTF-8 scalar bytes (1 MiB per scalar, 4 MiB total, including keys and feature names). Plain-scalar folding checks bytes before appending each fragment and preserves leading `-` and `?` on continuation lines. Reply-producing parses stop when the records and scalar bytes already imply an oversized response. The complete JSON-RPC body is serialized directly into a byte-bounded writer that also accounts for escaping and envelope overhead before framing.
  - A fatal stdin read error or a full outbound reply queue aborts the connection, interrupting active database work instead of waiting for it or for stalled stdout. Pending queries acquire the database gate only on execution, so disposing an abandoned query cannot block the database. The serial worker registers a single wakeup under the queue lock when no work remains; removing timed-out items cannot leave counting permits behind.
  - The reader and DB executor share a 32 MiB outbound budget for framed replies, including pending channel writes and the frame writing to stdout. Exhausting it aborts the connection; written and discarded frames return their reservations.
  - SQLite guards disarm before releasing the DB gate, including cancellation before execution. `db.query` rechecks cancellation after its start callback and setup, immediately before opening the reader. If streaming a `db.exec` or `db.query` result fails, or query serialization fails, reader disposal cannot prepare trailing statements; any transaction left open by the failed batch is rolled back if the connection started in autocommit mode. Cancellation cannot undo a successful commit.
  - Block and flow double-quoted scalars preserve each empty line after an escaped physical newline.
  - `JitAndNativeAot_ProduceByteIdenticalRpcResponses_AndPositiveBinarySizes` confirms exact byte-for-byte identical JSON-RPC response frames between JIT Release and NativeAOT Release across SQLite and YAML operations.

## 5. G# Language & Toolchain Observations (No Blocking Gaps)

No blocking G# gaps were encountered in S11 (`Microsoft.Data.Sqlite 11.0.1`, `SQLitePCL.raw.sqlite3_interrupt`, `gsgen` `JsonSerializerContext`, `PublishAot=true`, `TrimMode=full`, and `GalaxyTestHooks` all worked end-to-end with 0 warnings and 0 errors). Two minor G# syntax conventions noted during implementation:

1. **`map` is a reserved keyword (`GS0005` / `GS0366`):** Local variables cannot be named `map`; use `mapping` or another identifier.
2. **Literal `$` in interpolated strings (`GS0269`):** Escape literal `$` inside G# strings as `$$` (e.g. `"$$id"` for SQLite `$id` parameters) rather than `\$`; unicode scalar literals beyond U+FFFF use `char.ConvertFromUtf32(0x1F680)` rather than `\UXXXXXXXX`.
