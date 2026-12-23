# Contributing

See the [build and test instructions](README.md#building-and-testing) and
[CI checkpoint guide](docs/checkpoints/README.md).

## PR CI coverage

Low-risk PRs run `linux-x64`, `linux-musl-arm64`, and `win-x64`. Platform,
build, packaging, or unclassified changes run the full eight-RID matrix;
docs-only changes normally skip product jobs. A maintainer can apply
`ci:full` for the full matrix or `ci:<rid>` for an extra target, such as
`ci:osx-arm64` or `ci:win-arm64`. Use the exact names from the
[runner catalog](ci/runners.md). Adding or removing a label reruns CI;
labels still apply when new commits are pushed. See
[ADR-0114](docs/adr/0114-pr-rid-selection.md) for the selection rules.

## Bug priorities

Every bug has exactly one priority label:

| Label | Use for |
| --- | --- |
| `P0` | Red check on `main`, merge regression, crash, data loss, or exploitable security defect. |
| `P1` | Reproducible spec violation or correctness defect. |
| `P2` | Narrow defect, deferred edge case, or maintenance. |
| `P3` | Cosmetic or unlikely defect. |

Scheduled failures are filed automatically: `P0` when the same job passed on
the workflow's previous completed scheduled run on `main`, `P1` otherwise. Repeat
failures comment on the open issue without lowering its priority.
