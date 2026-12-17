# galaxy

Galaxy Agent Runtime.

## Repository Layout

- `src/Galaxy.Base/` — Tier 1 base primitives, compile-time build identity (`BuildIdentity`), and controllable clock (`ManualTimeProvider`, `RuntimeClock`).
- `src/Galaxy.Runtime.Core/` — Tier 2 runtime core (references `Galaxy.Base` only).
- `src/Galaxy.Runtime/` — Tier 3 runtime assembly (core and registered leaves).
- `src/galaxy-runtime/` — Standalone `galaxy-runtime` executable.
- `src/Galaxy.Cli/` — Standalone `galaxy` CLI executable (references `Galaxy.Base` only).
- `tools/` — NativeAOT-compatible tooling (`IdentityProbe`, `Galaxy.OsCoverage`, `Galaxy.SpikeCheck`).
- `ci/` — CI runner record (`ci/runners.md`) and cross-platform publish/verification scripts.
- `version.props` — Single central version source (`VersionPrefix`).
- `schema/` — Contract schemas.
- `test/` — Test harness (`Galaxy.Testing.Common`), unit/integration tests (`Galaxy.Base.Tests`, `Galaxy.Tools.Tests`), and isolated build/test fixtures (`test/Fixtures/`).
- [`bench/`](bench/README.md) — Stdio benchmark harness, hot-path host, report schema, and S7 record requirements.
- `spikes/` — Technical feasibility spikes.
- `docs/adr/` — Architecture Decision Records (see [`docs/adr/README.md`](docs/adr/README.md)).

## Building and Testing

Requires `.NET SDK 11.0.101` (pinned in `global.json`) and `Gsharp.NET.Sdk 0.6.85`:

```bash
dotnet build Galaxy.slnx
dotnet test Galaxy.slnx
```

