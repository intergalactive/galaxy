# Spike verdicts

Keep the human-readable result table, CI run links, workarounds, and owner
decisions in `spikes/<id>-<name>/VERDICT.md`. Before the P00 exit, add one
`p00-exit.json` file in the same directory. Copy the structure below, not the
sample result:

```json
{
  "spike": "S3",
  "p00Acceptance": "open",
  "targets": {
    "linux-x64": "pass", "linux-arm64": "pass",
    "linux-musl-x64": "pass", "linux-musl-arm64": "pass",
    "osx-arm64": "fail",
    "win-x64": "excluded", "win-arm64": "excluded"
  },
  "blocks": ["P00.06"]
}
```

Use the spike ID from the directory name and include all seven current target
keys from the [runner matrix](../ci/runners.md#target-matrix). Keep retired
target entries only in the historical verdicts recognized by SpikeCheck and
their matching JSON records. New verdicts must not include retired targets.
In a `G# Gaps` list, put the issue and waiting slice in paragraph text.
Continuation paragraphs count toward the same item; code blocks do not.
Each verdict must have one visible Markdown pipe table for target results.
Raw HTML, including comments, is not allowed; code blocks do not count.
Every JSON status must match its table row. Use `pass` for `pass` or
`pass-with-workaround` in the table, and `fail` for a failed target.
A `not-run` table row corresponds to
`excluded` or `not-run` in JSON only when excluded by the fixed scope or the
runner record. S3 covers Unix,
S4 covers Windows, and the other spikes cover all targets. Neither verdict
file may narrow the scope.

Keep `p00Acceptance` at `open` until the spike's P00 acceptance is complete.
Use `blocks` for the same set of phase and slice IDs recorded in the visible
`Blocked Phases` or `Blocked Slices` field or section of the verdict, or `[]`
if none. A section includes subheadings until a heading of the same or higher
level. A label with a value can appear in a paragraph, heading, or table cell,
including inside a quote. In a list it covers the nearest enclosing item
and its content, not its parent or siblings.
Line wraps and repeated whitespace in field labels and headings are treated
as single spaces.
Put IDs in visible text, link labels, or autolinks, not just in hidden link
destinations.
For exit, every failed target needs a recorded later-phase deferral:
the `blocks` list must be nonempty and contain only known later IDs. `P00`
and its slices always block exit. Use strict JSON with no extra or repeated
keys. See [ADR 0036](../docs/adr/0036-structured-p00-exit-verdicts.md).
