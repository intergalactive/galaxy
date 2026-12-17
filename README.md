# galaxy

Galaxy Agent Runtime.

## Repository Layout

- `src/Galaxy.Base/` — Tier 1 base primitives and controllable clock (`ManualTimeProvider`, `RuntimeClock`).
- `src/Galaxy.Runtime.Core/` — Tier 2 runtime core (references `Galaxy.Base` only).
- `src/Galaxy.Runtime/` — Tier 3 runtime assembly (core and registered leaves).
- `src/galaxy-runtime/` — Standalone `galaxy-runtime` executable.
- `src/Galaxy.Cli/` — Standalone `galaxy` CLI executable (references `Galaxy.Base` only).
- `schema/` — Contract schemas.
- `test/` — Test harness (`Galaxy.Testing.Common`), unit/integration tests (`Galaxy.Base.Tests`), and isolated build/test fixtures (`test/Fixtures/`).
- `bench/` — Performance benchmarks.
- `spikes/` — Technical feasibility spikes.
- `docs/adr/` — Architecture Decision Records (see [`docs/adr/README.md`](docs/adr/README.md)).

## Building and Testing

Requires `.NET SDK 11.0.101` (pinned in `global.json`) and `Gsharp.NET.Sdk 0.6.85`:

```bash
dotnet build Galaxy.slnx
dotnet test Galaxy.slnx
```

