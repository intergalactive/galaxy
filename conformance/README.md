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
