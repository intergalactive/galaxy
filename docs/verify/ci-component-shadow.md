# Affected-component shadow validation

The [plan](../adr/0125-shadow-affected-component-selection.md) is advisory.
It does not control any existing CI job. The classification job prints
a compact summary and uploads `component-shadow-attempt-N` for PRs whose
verified base already contains the policy. There is intentionally no
self-approval path during bootstrap. The artifact records the base, merge base,
head, checkout, run, attempt, labels, policy digest, component reasons,
candidate RID/suite inventory, both publish forms where already applicable,
and expected reports. `ci:full` still takes effect normally; the separate
counterfactual only measures what the candidate would retain without it.

## Review or regenerate the graph

On a trusted, clean Linux checkout with the SDK from `global.json`:

```bash
MSBUILDDISABLENODEREUSE=1 python3 ci/component_shadow.py generate
git diff -- ci/project-graph.json
python3 ci/component_shadow.py check-fingerprint
MSBUILDDISABLENODEREUSE=1 python3 ci/component_shadow.py check
```

Stage new graph inputs before regenerating so Git lists them. Review
reference changes and the non-reference map together. The checked-in
graph fingerprints declared inputs and tracked repo-local imports
observed during graph evaluation. Untracked NuGet restore imports are
not recorded. A changed MSBuild XML document can trigger evaluation at a
nonstandard path, but unrelated XML files and directories are not
fingerprinted. The RID definition is both a graph input and part of the
policy digest.

Graph-affecting MSBuild conditions must depend only on declared graph
inputs, not on ordinary marker files.

Only `gate` requires the isolated project-graph job. It checks the
fingerprint on PR and merge-queue checkouts without MSBuild. When a graph
input or the snapshot changes, it regenerates the graph in memory and
compares the complete output, including imports and project references.
Commit `ci/project-graph.json` with the input change. The graph job runs
in parallel with classification and product jobs; it cannot supply
selection outputs. Main-push drift checking and PR shadow plans remain
advisory.
Platform conditions not faithfully represented by a Linux evaluation,
native sources, publish inputs outside the reviewed pilot, and unfamiliar
paths remain full. The ten named test suites are whole-suite candidates;
there is no trait or shard filtering in this step.

## Managed prompt RID pilot

The separate `prompt-rid-pilot` list in `ci/component-map.json` proposes
`linux-x64`, `linux-musl-arm64`, and `win-x64`, plus requested RIDs. It
requires a change to one of the named Runtime.Core prompt files. Its
companions are exact test, golden, whitespace helper, and conformance
metadata paths. The planner checks regular, bounded files on both sides
of the diff. It rejects platform markers and host API references (such as
OS, architecture and path-separator APIs), except for the exact existing
test-fixture lines, and rejects prompt metadata not confined to the
original spec IDs and the two named test classes.

The plan keeps full compilation, every suite on each proposed RID, both
publish forms wherever the deployed PR policy would publish on a
retained RID, and the same Wire trigger. The artifact's `would_skip`
records the proposed omitted legs and their publish forms relative to
the deployed path plan; explicit full overrides record
`would_skip_without_full_label` against the no-override baseline. The report separately
compares the candidate to the jobs and artifacts that actually ran. No
workflow consumes the candidate or these fields to skip work.
Use `per_policy.<digest>.by_candidate.reviewed-prompt-rids` for the
pilot's rollout counts; do not pool the older suite candidates with it.

## Compare with product runs

Use authenticated `gh` with `actions:read` access. Collect a bounded sample
without starting CI or staging artifacts on disk:

```bash
python3 ci/compare_component_shadow.py --repo intergalactive/galaxy \
  --since 2026-12-26 --recent 60
```

The date is inclusive in UTC. The collector takes the newest completed
PR CI runs within the bound (maximum 100), including red and cancelled runs.
It compares their **first attempts**, so a successful retry does not erase
a missed failure. Runs missing their first-attempt plan are reported as
unclassifiable; expired or unusable timing artifacts cannot qualify.
An unavailable Git merge base is recorded as `null` and cannot qualify.
Stale or invalid policy fallbacks with usable identity and catalog remain
visible as diagnostic rows, but do not contribute to rollout counts or
component hit rates.
Check `sample.matching_runs` versus `sample.runs` for window truncation.
The report uses existing job metadata, timeout annotations and small JSON
artifacts only. It neither starts CI nor changes selection. Component hit
rates divide selection counts by non-cancelled full first attempts whose
plans name that component; the separate qualifying count counts distinct
PRs within each policy digest. Cancelled attempts and explicit retries are
diagnostic only for sample counts. Confirmed first-attempt misses (even
when the job is later cancelled) remain in `missed_failures`; retry misses
are reported separately under `retry_missed_failures`. Each omitted RID
counts at most once per attempt; its failed suites are listed separately
in the row's `missed_details`.

To inspect a specific run or retry, collect the existing timing artifacts
and shadow plan, keeping runs and attempts separate. For example, with
`run` set to a completed full CI run ID:

```bash
gh run download "$run" -R intergalactive/galaxy \
  -p 'component-shadow-attempt-1' -p 'ci-timing-*-attempt-1' \
  -D "artifacts/shadow/$run"
python3 ci/compare_component_shadow.py --repo intergalactive/galaxy \
  --reports artifacts/shadow "$run:1"
```

Batch up to 30 explicit `RUN[:ATTEMPT]` identifiers per command. Use the
full seven-RID observations for validation; keep partial observations for
diagnosis only. The collector reads attempt jobs and matches saved suite
observations to the plan's checkout. It lists actual and proposed RIDs,
publish evidence, report gaps, failed suites or legs the candidate would
omit, and per-component selection counts. The collector uses the
recorded publish-form selection and successful upload to verify form
coverage. Older combined uploads represent both forms. A failed
leg without usable suite evidence, stale or missing telemetry, an empty
suite, or a reused job is not a clean observation. Never treat a lower
failure count from incomplete evidence as parity.
Failed upload or verification steps can be missed even on a retained RID
if the candidate skips the entire affected publish. Matching phase evidence
can identify a specific failed or timed-out form. For a confirmed product-step
failure, the collector falls back to job-log phase markers when timing JSON
is missing or unusable. Ambiguous failures are gaps; cancellation alone is
not a missed failure.

The rollout threshold is **at least 30 distinct, gap-free full PRs for
one reviewed policy where the candidate omits work the deployed policy
would run without a `ci:full` override,
with zero missed failures**, plus the synthetic fixtures. A full fallback
that omits nothing does not count. Check `per_policy`,
`unclassifiable`, and per-attempt `gaps` and `omissions`; never pool policy
revisions. For example, forcing a full run on a documentation-only PR
does not validate new narrowing. A full PR fallback keeps all seven
build/test RIDs and Wire, but expects publishes only on the four PR
publish representatives. Until the threshold is met, do not enable narrowing.
