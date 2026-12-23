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
  `Superseded by ADR-NNNN`.

## Index

The numbered files in this directory are the index. Each file name carries its
number and title, and each ADR starts with its title, `Status`, and `Date` (see
the template below). An architecture test checks that header for every ADR, so
the directory listing stays accurate without a hand-maintained table
([ADR-0113](0113-adr-index-from-file-names.md)).

