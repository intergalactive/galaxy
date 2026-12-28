# SDK conformance manifests

For new entries, use `spec-tables/<slice>.json` and `coverage/<slice>.json`,
where `<slice>` is the exact slice ID (for example, `P03.40`). Existing
entries stay in their owning fragments; pre-fragment entries are in
`baseline.json`. If two changes update the same entry, combine the evidence
in that entry rather than declaring its key twice.

- Put new section declarations, feature or divergence rows, and `testCoverage`
  rows in your spec-table fragment. Use the same table names and shapes as
  `spec-tables/baseline.json`; omit tables you do not change.
- To assign new coverage keys to your slice, run this from the repository root:

  ```sh
  dotnet run --project conformance/runner -- validate --write-coverage --coverage-fragment P03.40.json
  ```

  This regenerates scenario-derived coverage in place and puts only new keys
  in the named fragment. If there are no new keys, omit `--coverage-fragment`.
  For standalone unit-only requirement IDs (such as `01-2-U999`) that are
  not declared in a spec table, add the key and its `xunit:` references to the
  coverage fragment directly before regenerating.
- Run `dotnet run --project conformance/runner -- validate` to check all
  fragments. See [ADR-0133](../docs/adr/0133-conformance-manifest-fragments.md).

## Runtime tier

After building the solution, pass the .NET driver and the runtime executable
from the build under test (use `.exe` paths on Windows):

```sh
dotnet run --project conformance/runner -c Release --no-build -- run \
  --tier runtime --sdk dotnet \
  --driver conformance/drivers/dotnet/bin/Release/net11.0/galaxy-conformance-dotnet \
  --runtime src/galaxy-runtime/bin/Release/net11.0/galaxy-runtime \
  --junit artifacts/conformance-runtime.xml
```

The runner supplies a stdio connection with `--offline`, resolves a scenario's
recording under `conformance/recordings/`, and selects replay mode. The .NET
driver relays session notifications so the runner can compare their sequence
and correlation links against `golden.file` under `conformance/goldens/`.
The runner waits for and includes the `golden.through` event before stopping. The
comparison ignores timestamps and non-correlation payload values, renumbers
IDs consistently, and coalesces only adjacent streaming chunks with equivalent
links. `observe` still sees every notification.
Runtime recordings are hand-authored and sanitized.
`replay-001` uses a copy of the one-turn Anthropic recording; the integration
test checks that it matches the source under `recordings/p03/`.
