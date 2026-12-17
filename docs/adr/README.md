# Architecture Decision Records (ADRs)

This directory records the durable architectural, design, and toolchain decisions
for Galaxy.

## Governance Rule

Every pull request that introduces, revises, or supersedes an architectural,
design, protocol, security, build, or toolchain decision **must** add a new ADR
or update the affected ADR's status and cross-references in the same PR.

## Naming and File Layout

- Files are numbered sequentially with four zero-padded digits and kebab-case
  titles: `NNNN-short-descriptive-title.md` (for example,
  `0001-dotnet-11-and-gsharp-toolchain.md`).
- Accepted ADRs are immutable in spirit: when a decision changes, add a new ADR
  that supersedes the old one, update the old ADR's `Status` to
  `Superseded by ADR-NNNN`, and update the index table below.

## Index

| ADR | Title | Status | Date |
| --- | --- | --- | --- |
| [0001](0001-dotnet-11-and-gsharp-toolchain.md) | .NET 11, G# SDK Toolchain, Layering, and Trim/AOT Discipline | Accepted | 2026-12-16 |
| [0002](0002-deterministic-test-harness-and-clock-hook.md) | Deterministic Test Harness, Controllable Clock, and Release-Stripped Clock Hook | Accepted | 2026-12-16 |
| [0003](0003-build-identity-and-ci-matrix.md) | Central Version Source, Compile-Time Build Identity, OS-Matrix CI, and Spike Governance | Accepted | 2026-12-16 |
| [0006](0006-contract-schema-bundle-and-lint.md) | Contract Schema Bundle and Lint | Accepted | 2026-12-17 |
| [0007](0007-generated-contracts.md) | Generated G# Contracts and Open Wire Unions | Accepted | 2026-12-17 |
| [0013](0013-conformance-scenario-format-and-runner.md) | Conformance Scenario Format and Runner | Accepted | 2026-12-17 |
| [0016](0016-scripted-peer-and-wire-tier.md) | Scripted Peer and Wire-Tier Conformance Harness | Accepted | 2026-12-17 |
| [0019](0019-dotnet-conformance-driver-shell.md) | .NET Conformance Driver Shell | Accepted | 2026-12-17 |

## Template

Copy this structure when creating a new ADR:

```markdown
# ADR-NNNN: Short Descriptive Title

- **Status:** Proposed | Accepted | Superseded by ADR-XXXX | Deprecated
- **Date:** YYYY-MM-DD

## Context

Describe the problem, constraints, and forces motivating the decision.

## Decision

State the decision clearly and concretely, including invariants and enforcement
mechanisms.

## Alternatives Considered

List viable alternatives and why each was not chosen.

## Consequences

Document positive outcomes, trade-offs, operational requirements, and follow-up
work.
```
