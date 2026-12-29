# Contributing

See the [build and test instructions](README.md#building-and-testing) and
[CI checkpoint guide](docs/checkpoints/README.md).

## Before pushing a PR candidate

Batch local review fixes, necessary base syncs, and generated-file fixes into
one independently reviewed candidate. On that exact integration tree, run
`python3 ci/preflight.py` with the .NET SDK in `global.json` on `PATH`.
It builds `Galaxy.slnx` in Release, verifies the string catalog, and runs its
normal Release test projects with `--no-build`. Each selected suite must
produce a fresh, nonempty TRX in `artifacts/preflight/`.

For affected local checks, repeat `--suite` with the test project names
listed by `--help`. For example:

```sh
python3 ci/preflight.py --suite Galaxy.Base.Tests --filter 'FullyQualifiedName~NoticeAndLayoutTests'
```

After a base update, prioritize `NoticeAndLayoutTests`, `RequestPipelineTests`
and `WireTierIntegrationTests`. Run preflight on a clean worktree without
editing it during the checks. Paste its `Preflight evidence:` line into the
PR. It records HEAD, its tree, the PR target ref (`base_ref`), and the merge
base SHA (`base`). The target defaults to the local `refs/remotes/origin/main`,
not the current branch's upstream. Use `--base <ref>` for a different PR
target. If the merge base is unavailable or differs from the reviewed base,
record the reviewed base separately. `--allow-dirty` is for diagnostics
only: the reported tree is the committed tree, not the uncommitted changes.
Refresh review and local results if base, head or tree moves before
submission. Recheck labels and any live waiver before landing.
Keep unrelated PRs independent; diagnostic pushes are fine when a problem
needs hosted hardware. Local results do not replace CI or `gate`.

## PR CI coverage

Low-risk PRs run `linux-x64`, `linux-musl-arm64`, and `win-x64`. Platform,
build, packaging, or unclassified changes run the full seven-RID matrix;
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

## Scheduled CI

[Product CI nightly](.github/workflows/nightly-ci.yml) runs at 06:17 UTC on
`main`. Dispatch that workflow on `main` for an on-demand equivalent. Both run
all seven [RID legs](ci/runners.md#target-matrix), including publishing and
Wire conformance. The nightly does not cancel an in-progress run.

A red product leg opens a `P0` ahead of all other priorities. The issue links
the failed job and logs, records the first bad SHA, and compares it with the
last observed green for that leg when available. Repeats update the same issue
once per attempt. A newer completed success of the same leg closes it; an issue
labeled `flaky` needs two consecutive clean runs. Recurrence reopens it. This
is a stop-the-line signal for the owner, not a required status, automatic merge
block, or automatic revert. See [ADR-0115](docs/adr/0115-nightly-full-matrix-and-p0-reporting.md).

Other scheduled workflows retain their existing priority rule: `P0` when the
same job passed on the workflow's previous completed scheduled run on `main`,
`P1` otherwise. Repeats comment on the open issue without lowering its priority.
