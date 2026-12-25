# ADR-0133: Conformance Manifest Fragments

- **Status:** Accepted
- **Date:** 2026-12-25
- **Issue:** [#508](https://github.com/intergalactive/galaxy/issues/508)

## Decision

Keep coverage and spec-table rows in `conformance/coverage/*.json` and
`conformance/spec-tables/*.json`. New slices use their exact slice ID as the
filename in each directory, for example `P03.40.json`. A slice creates only
the fragments it needs. Spec-document prefixes and phase suffixes describe
requirements, not the slices that implement them. A slice can span several
spec documents, and concurrent slices can add keys with the same prefix and
phase. Per-slice files avoid both kinds of overlap.

Move the existing maps unchanged into `baseline.json` in each directory.
Their rows predate this ownership convention; some accumulate contributions
from several slices, and others are not slice-specific. Update existing rows
in their owning fragments instead of declaring the same key again.

The runner loads fragments in ordinal filename order. It merges coverage keys
and, independently, the rows of each named spec table. For `requiredSections`
and `otherSections`, the section strings are the keys and their order within
each fragment is preserved. Duplicate keys in the same map or section list
fail with both source paths. The merged coverage output stays ordinal by
section and evidence ID; validation still checks canonical committed coverage
bytes, now per fragment.

See [the contributor instructions](../../conformance/README.md) for adding
rows and regenerating coverage. This amends [ADR-0013](0013-conformance-scenario-format-and-runner.md).
