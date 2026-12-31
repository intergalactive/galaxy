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

## SDK driver operations

| Operation | Arguments and result |
| --- | --- |
| `defineTool` | Accepts tool declaration fields and optional `handler` callback behavior. Returns the wire declaration with `hasHandler` derived from handler presence, default description `""`, and default parameters `{"type":"object"}`. Does not invoke the handler. |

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
driver relays session notifications. The spec-defined `golden` string array
compares all observed session event types in order, including events drained
at shutdown. A separate `eventGolden` compares a correlated window against
its `file` under `conformance/goldens/`. The window includes events through the
specified `occurrence` (default 1) of `through`. The runner waits for that
boundary only after the named `afterStep`; stop operations have no implicit
wait. Every notification in the window must route to the `sessionId` returned
by the `sessionFrom` step. The fixture comparison ignores timestamps and
non-correlation payload values, renumbers IDs consistently, and coalesces only
adjacent streaming chunks with equivalent links. `observe` still sees every
notification.
Runtime recordings are hand-authored and sanitized.
`replay-001` and `replay-002` use a copy of the a0 Anthropic recording; the integration
test checks that it matches the source under `recordings/p03/`.
Before the last `client.stop` or `client.forceStop` (or after the last step),
the runner calls `replay.finish` on a scenario with a `recording`. Before
finish it waits for deferred model RPCs to reach a replay decision or return.
It does not wait for a held RPC to return: force-stopping the client can be
what releases it. The scenario fails if the report has any miss or a
nonzero `unused` count. A
scenario's recording must therefore hold only the replies it uses.
