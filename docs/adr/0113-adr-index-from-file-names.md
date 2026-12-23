# ADR-0113: ADR index from file names

- **Status:** Accepted
- **Date:** 2026-12-23

## Context

`docs/adr/README.md` kept a hand-maintained index table with one row per ADR.
Every pull request that added an ADR appended a row at the end of that table.
Rows from concurrent pull requests are adjacent, so every merge to `main` made
each other open ADR pull request conflict on the same line. Resolving that
conflict needs a new push, and each push reruns the full CI matrix, including
the macOS legs that bound pull request throughput. The table also added no
information beyond each ADR's file name and header.

## Decision

- The numbered files in `docs/adr/` are the index. A file name is
  `NNNN-kebab-case-title.md`.
- Each ADR starts with `# ADR-NNNN: Title`, followed by `- **Status:** …` and
  `- **Date:** YYYY-MM-DD`. Status is `Proposed`, `Accepted`, `Deprecated`, or
  `Superseded by ADR-NNNN` (optionally linked), optionally followed by `; ` and
  a note such as a partial supersession.
- `RepositoryTests.AdrFilesCarryNumberTitleStatusAndDate` enforces these
  rules and rejects duplicate numbers.
- Pull requests no longer edit `docs/adr/README.md` to add an ADR.

## Alternatives Considered

- **Keep the table and resolve conflicts by hand.** This costs a full CI run per
  open pull request after every merge.
- **A union merge driver for the README.** GitHub does not apply custom merge
  drivers when it computes pull request mergeability.
- **Generate the table in CI.** A generated file that is committed still
  conflicts, and a bot commit to `main` needs extra permissions.

## Consequences

- Concurrent ADR pull requests no longer conflict with each other.
- Readers browse the directory listing or open the files. Titles are in the
  file names, and status is in each header.
- A malformed ADR header now fails the architecture tests.
