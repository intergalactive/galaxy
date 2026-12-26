# Affected-component shadow validation

The [plan](../adr/0125-shadow-affected-component-selection.md) is advisory.
It does not control any existing CI job. The classification job prints
a compact summary and uploads `component-shadow-attempt-N` for PRs whose
verified base already contains the policy. There is intentionally no
self-approval path during bootstrap. The artifact records the base, head,
checkout, run, attempt, labels, policy digest, component reasons,
candidate RID/suite inventory, both publish forms where already applicable,
and expected reports. `ci:full` still takes effect normally; the separate
counterfactual only measures what the candidate would retain without it.

## Review or regenerate the graph

On a trusted, clean Linux checkout with the SDK from `global.json`:

```bash
MSBUILDDISABLENODEREUSE=1 python3 ci/component_shadow.py generate
git diff -- ci/project-graph.json
MSBUILDDISABLENODEREUSE=1 python3 ci/component_shadow.py check
```

Stage new graph inputs before regenerating so Git lists them. Review
reference changes and the non-reference map together. The checked-in
graph fingerprints tracked project/build inputs; routine source changes
do not force reevaluation. The RID definition is both a graph input and
part of the policy digest. The main-push drift check and PR plan run in a
separate advisory job that product jobs and `gate` do not depend on.
Platform conditions not faithfully represented by a Linux evaluation,
native sources, publish inputs outside the reviewed pilot, and unfamiliar
paths remain full. The ten named test suites are whole-suite candidates;
there is no trait or shard filtering in this step.

## Compare with product runs

For already completed PR CI runs, collect the existing timing artifacts
and the shadow plan, keeping runs and attempts separate. Use authenticated
`gh` with `actions:read` access. Do not dispatch extra jobs just to fill the
sample. For example, with `run` set to a completed full CI run ID:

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
