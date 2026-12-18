# Spike verdicts

Keep the human-readable result table, CI run links, workarounds, and owner
decisions in `spikes/<id>-<name>/VERDICT.md`. Before the P00 exit, add exactly
one standalone fenced block with the info string `p00-exit`. Copy the
structure below, not the sample result:

````markdown
```p00-exit
{
  "spike": "S3",
  "p00Acceptance": "open",
  "targets": {
    "linux-x64": "pass", "linux-arm64": "pass",
    "linux-musl-x64": "pass", "linux-musl-arm64": "pass",
    "osx-x64": "fail", "osx-arm64": "fail",
    "win-x64": "excluded", "win-arm64": "excluded"
  },
  "blocks": ["P00.06"]
}
```
````

Use the spike ID from the directory name and include all eight target keys.
Use `pass` for passing tests, including a documented workaround, and `fail`
for a failed applicable target. Use `excluded` or `not-run` only outside the
spike's OS scope or on a cross-build-only runner. S3 covers Unix, S4 covers
Windows, and the other spikes cover all targets.

Keep `p00Acceptance` at `open` until the spike's P00 acceptance is complete.
Use `blocks` for the phase and slice IDs this verdict blocks, or `[]` if
none. For exit, every failed target needs a recorded later-phase deferral:
the `blocks` list must be nonempty and contain only known later IDs. `P00`
and its slices always block exit. Use strict JSON with no extra or repeated
keys. See [ADR 0036](../docs/adr/0036-structured-p00-exit-verdicts.md).
