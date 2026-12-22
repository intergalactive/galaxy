# ADR-0086: Request goldens and prompt-contract checks

- **Status:** Accepted
- **Date:** 2026-12-22

## Context

Replay tests need to ignore volatile details without ignoring changes to user
messages or their layout. Other tests need to freeze the exact request bytes,
including the system prompt and JSON formatting. Prompt prose also needs
functional checks that survive deliberate rewording.

## Decision

Use the shared `RequestGolden` test helper with an explicit mode:

- **Normalized:** Normalize both canonical request bodies with the existing
  replay normalizer and compare them with the replay comparator. Pass separate
  `captureOptions` and `liveOptions` when roots or other normalization inputs
  differ. An omitted option uses the replay defaults on that side. Reports name
  the differing JSON paths and values.
- **Raw:** Compare bytes without parsing, decoding, or converting line endings
  for equality. Reports show the first differing offset and nearby text. Git
  does not convert line endings in `*.request.golden.json`.

The comparator does no I/O. `MatchesFile` only reads the golden. To update a
golden, capture a canonical request locally and run the explicit
`golden --update` command from the repository root:

```bash
dotnet run --project conformance/runner/Galaxy.Conformance.Runner.gsproj -- \
  golden --update path/to/capture.json path/to/name.request.golden.json
```

The command requires an existing destination directory and a JSON object with a
`messages` array. It copies the capture bytes unchanged and refuses to run if
any of `CI`, `GITHUB_ACTIONS`, `TF_BUILD`, `JENKINS_URL`, `BUILDKITE`,
`GITLAB_CI`, or `TEAMCITY_VERSION` is present, regardless of its value. Before
committing a golden, review the diff and confirm the capture contains only
synthetic data.

Use `PromptContractCheck` with a target word count and named evidence
predicates, one per directive. The checker counts runs of non-whitespace
characters in the supplied text, accepts both exact ±25% boundaries without
rounding, and reports every missing directive by name. Callers choose
evidence that can accommodate equivalent wording; see
[intergalactive/galaxy#311](https://github.com/intergalactive/galaxy/issues/311)
for the open question on counting and evidence conventions.

## Alternatives considered

Using one comparison mode would either freeze volatile fields or miss exact
layout regressions. Storing only normalized JSON would lose in-memory replay
provenance, such as whether a placeholder represents a recorded tool
interruption. Keeping canonical captures preserves that distinction and lets
the same golden serve raw comparisons. Reblessing in the assertion path would
let an ambient setting turn a test into a write operation. Requiring verbatim
directive text would turn a functional contract into a prose golden.

## Consequences

Replay and layout tests can share fixtures and report differences without
changing them. Prompt checks enforce only the word range and the evidence
callers encode; they do not prove semantic equivalence.
