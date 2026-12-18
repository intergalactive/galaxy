# S11: SQLite and YAML in the NativeAOT RPC Executable

- **Spike:** S11
- **Overall Verdict:** `go` for NativeAOT feasibility and cooperative SQLite interruption; no hard wall-clock deadline is established.
- **Toolchain:** `.NET SDK 11.0.101` (Runtime `11.0.1`), `Gsharp.NET.Sdk 0.6.85`, `Microsoft.Data.Sqlite 11.0.1`, `SQLitePCLRaw.bundle_e_sqlite3 3.0.5`, `SQLite 3.53.4`
- **CI Run:** https://github.com/intergalactive/galaxy/actions/runs/50111295868

## Summary

Approve **`Microsoft.Data.Sqlite 11.0.1`** (bundled `SQLite 3.53.4` `e_sqlite3` native sidecar with FTS5 and `THREADSAFE=1`) paired with the **in-house zero-dependency `YamlNodeReader.gs`** for P03.23 (front-matter reading) and P04 (replay recordings). Auditing `SQLite 3.53.4` confirmed native `e_sqlite3` assets for **all 8 Galaxy target RIDs**, including `linux-musl-x64`, `linux-musl-arm64`, and `win-arm64`. Adopting the in-house `YamlNodeReader` avoids `YamlDotNet 18.1.1`'s `+1.07 MiB` NativeAOT runtime-`Regex` footprint and missing trim/AOT assembly annotations while preserving single-pass anchor/alias/tag detection with exact 1-based line numbers and zero alias expansion.

All eight native targets passed **34/34** tests each (JIT Release, NativeAOT Release `TrimMode=full`, JIT Debug+`GalaxyTestHooks=true`, and NativeAOT Debug+`GalaxyTestHooks=true`) in CI run `50111295868`, with **0 warnings, 0 errors, and 0 `IL2xxx`/`IL3xxx` diagnostics**. On `linux-x64` Release NativeAOT, `Spike.S11.SqliteYaml` measured **4,197,928 bytes (4.00 MiB)** plus **1,470,824 bytes (1.40 MiB)** for the bundled `libe_sqlite3.so` sidecar (**5.41 MiB** total deployed footprint, `+2.03 MiB` over S2). Following this CI run, review hardening decoupled frame ingestion from FIFO DB execution (aborting active/queued `db.exec` and timed queries on fatal framing errors), capped active/queued DB operations before `BeginQuery` (rejecting excess with `-32012` without blocking framing or `ping`), made stdout writes abortable on fatal abort while preserving clean-EOF draining, added pre-write JSON-escaped UTF-8 byte counting for cells/column names/fallback strings (rejecting `SELECT replace(hex(zeroblob(1500000)), '0', char(1));` without allocating 18 MB), and hardened `YamlNodeReader.gs` (`...#literal`, syntactic quoted-key lookahead, multiline quoted line-end whitespace folding, empty mapping keys `: !custom value`, and compact flow `{items:[one]}` / `[items:[one]]`), bringing the local `linux-x64` suite to **49/49** passing. See [FINDINGS.md](FINDINGS.md) for package hashes, binary size deltas, and full empirical details.

## Target Verdicts

| RID | Verdict | CI Run | Notes |
| --- | --- | --- | --- |
| `linux-x64` | `pass` | https://github.com/intergalactive/galaxy/actions/runs/50111295868/attempts/1 | 34/34 passed (84 s); SQLite `3.53.4` + FTS5 + `e_sqlite3`, JIT + NativeAOT Release & ClockHook, 0 IL warnings. |
| `linux-arm64` | `pass` | https://github.com/intergalactive/galaxy/actions/runs/50111295868/attempts/1 | 34/34 passed (152 s); SQLite `3.53.4` + FTS5 + `e_sqlite3`, JIT + NativeAOT Release & ClockHook, 0 IL warnings. |
| `linux-musl-x64` | `pass` | https://github.com/intergalactive/galaxy/actions/runs/50111295868/attempts/1 | 34/34 passed (84 s) in `alpine:3.21`; bundled musl `libe_sqlite3.so` verified natively, 0 IL warnings. |
| `linux-musl-arm64` | `pass` | https://github.com/intergalactive/galaxy/actions/runs/50111295868/attempts/1 | 34/34 passed (121 s) in `alpine:3.21`; bundled musl `libe_sqlite3.so` verified natively, 0 IL warnings. |
| `osx-x64` | `pass` | https://github.com/intergalactive/galaxy/actions/runs/50111295868/attempts/1 | 34/34 passed (258 s); bundled `libe_sqlite3.dylib` verified natively, 0 IL warnings. |
| `osx-arm64` | `pass` | https://github.com/intergalactive/galaxy/actions/runs/50111295868/attempts/1 | 34/34 passed (84 s); bundled `libe_sqlite3.dylib` verified natively, 0 IL warnings. |
| `win-x64` | `pass` | https://github.com/intergalactive/galaxy/actions/runs/50111295868/attempts/1 | 34/34 passed (112 s); bundled `e_sqlite3.dll` verified natively with `Pooling=False` clean file teardown, 0 IL warnings. |
| `win-arm64` | `pass` | https://github.com/intergalactive/galaxy/actions/runs/50111295868/attempts/1 | 34/34 passed (153 s); bundled ARM64 `e_sqlite3.dll` verified natively, 0 IL warnings. |

## Verified Behavior

- **SQLite 3.53.4, FTS5, and pragmas:** Verified `journal_mode = wal`, `foreign_keys = 1` (rejecting FK violations with `SQLITE_CONSTRAINT_FOREIGNKEY` 19/787), `busy_timeout = 5000`, FTS5 boolean `bm25` and phrase `MATCH` queries, multi-statement batch error propagation and transaction rollback, exact 64-bit integer and finite `float64` validation, connection generation fencing, and zero-copy pre-materialization `sqlite3_column_bytes` budget rejection (`SELECT zeroblob(200000000);`).
- **Deterministic cancellation and shutdown:** Verified `ManualTimeProvider`-driven `SQLitePCL.raw.sqlite3_interrupt(conn.Handle)` interrupting recursive CTE queries cleanly with native `SQLite Error 9` while leaving the same `SqliteConnection` healthy, synchronized `sqlite3_interrupt` cancellation/disposal for active `db.exec` commands, cancelable semaphore waits for queued timed queries, immediate abort on broken stdout or fatal framing errors, and `maxOutboundBodyBytes`-bounded fallback error responses even with oversized string IDs.
- **In-house `YamlNodeReader.gs`:** Verified golden-matched front-matter and replay-recording node trees, exact 1-based line reporting for anchors (`&`), aliases (`*`), and tags (`!`/`!!`/`!<...>`) without alias expansion, linear O(N) multiline scanning, depth-60 DTO serialization (`MaxDepth = 512`), rejection of explicit mapping keys (`? ...`), and preserved plain-scalar state across internal whitespace in flow collections (`[rock 'n roll, stop]`), with byte-identical JIT and NativeAOT RPC parity.

## SQLite lock contention

A deadline starts at query admission. A query with a positive `timeoutMs` owns
its SQLite `BUSY` retry loop. It waits in cancellable intervals up to 25 ms and
checks cancellation before every prepare and step. The five-second budget
counts lock waits per statement, not successful execution. `sqlite3_interrupt`
still handles active VM work. A native progress handler checks cancellation at
a 1,000-instruction interval, and a commit hook covers short writes that could
finish before the first poll. Both hooks are removed and the native 5 s busy
timeout is restored before the connection is handed to another operation. See
[ADR-0035](../../docs/adr/0035-s11-sqlite-lock-wait-cancellation.md).

The Linux x64 regressions run JIT and NativeAOT against a second connection
holding a write lock in WAL mode. After observing a lock wait, they advance
the injected clock and require a cancellation reply within three seconds,
whether the other writer keeps or releases the lock. A retry-boundary test
forces cancellation and lock release after `BUSY` and counts native step
calls. Statement-entry tests force the deadline after the managed check and
disable the interrupt signal to verify both native callbacks. The cancelled
writes insert no rows, and the connection remains usable. A separate batch
verifies that a successful statement taking over five seconds does not consume
the next statement's lock-wait budget. The full local Linux x64 suite passed
74/74 tests, with no trim/AOT diagnostics.

This is not a bound on native I/O, rollback, disposal, or RPC delivery in
general. #42 tracks the allowed deadline overshoot and which phases the
deadline covers. Untimed queries, `db.exec` and `db.open` retain their existing
busy wait behavior. The prior eight-RID CI evidence predates this change.

## G# Gaps

None. Zero blocking G# toolchain gaps were encountered across all 8 native targets (`Microsoft.Data.Sqlite 11.0.1`, `SQLitePCL.raw.sqlite3_interrupt`, `gsgen`, `PublishAot=true`, `TrimMode=full`, and `GalaxyTestHooks` all built and ran with 0 warnings and 0 errors). Minor G# syntax conventions (`map` keyword and `$$` string interpolation escaping) are noted in [FINDINGS.md](FINDINGS.md#5-g-language--toolchain-observations-no-blocking-gaps).
