# ADR-0166: Prepare tool input at per-call dispatch

- **Status:** Accepted
- **Date:** 2026-12-27

## Context

The request snapshot, live metadata and model projection can each know
different offered tools. Spec 08 §7.3 checks the combined offering before
interpreting the input, then dispatches by first match. The provider has a
separate responsibility for wire diagnostics and output-limit truncation
([ADR-0092](0092-tool-vocabulary-and-component-boundaries.md)).

## Decision

- Extend the session tool invoker with a per-call future. Return failures before
  building a permission request, and reuse its existing permission gate.
  Approved calls hand parsed input to an injected backend. This slice supplies
  fixture routing, not production backend registration or batch settlement.
- Consume policy-filtered inventories. List callable names in snapshot, live
  metadata, and projection order, taking the first occurrence of each name.
  Live metadata takes precedence for route
  selection when an entry appears in both inventories. Absent inventories do not
  establish an allowlist; an explicitly empty inventory does. Rows without a
  fixture route or a supported native input shape are not callable. An
  external name is handled according to the earlier external rows. Normalize
  even an empty available list in replay.
- Share JSON preparation between the provider and the invoker without
  introducing a Core dependency on the tool leaf. Decode execution input
  once, requiring progress when unwrapping strings.
  Replace lone surrogate code units without changing valid pairs or escaped
  literal backslashes. Retain the parsed object for permissions and dispatch;
  when compatibility rules change fields, rebuild only the normalized object.
  External JSON is not subjected to built-in field validation. Freeform calls
  keep their original input and a string-schema patch override gets bare text.
- Keep provider output-limit handling ahead of offered schema checks. Reuse
  the parsed object for the schema check, preserving genuine wire diagnostics.
  Only if the prepared prompt identifies the offered tool as a built-in may
  the provider try the shared normalized form. An unresolved flattened range
  for built-in `view` goes through to its field validator. For external
  tools and tools of unknown origin, the provider checks the object it
  hands off without built-in field coercions.

## Open wording and ordering

Sections 08 §7.3 and §7.4 do not select list order, say how to display an empty
list, or spell out which path to quote for incomplete flattened keys. Until
clarified, preserve inventory order, format the empty join with S08-001, and
name the missing literal key (`"view_range[1]": Required`). Use dotted paths
for parsed arrays. Use `Invalid input: Invalid JSON` for malformed JSON at
this boundary; the provider keeps its own diagnostics. Shape checks here do not
replace backend-specific constraints, runtime admission, or mode exceptions.
Workflow concurrency values within the declared integer type can exceed the
effective 4,096 cap; the workflow engine owns clamping. A schedule `wakeup`
without a delay ends the self-paced loop. Require a reason only when rearming.

## 2026-12-27 update: Preserve numeric shell IDs

The owner decision in [#602](https://github.com/intergalactive/galaxy/issues/602)
confirms the interim dispatch behavior except for numeric `shellId` coercion.
As tracked in [#616](https://github.com/intergalactive/galaxy/issues/616), copy
the original JSON number token into the string without rounding or reformatting.
`10`, `10.0`, `1e1`, and `-0` become `"10"`, `"10.0"`, `"1e1"`, and `"-0"`.
String IDs and number canonicalization elsewhere are unchanged.
