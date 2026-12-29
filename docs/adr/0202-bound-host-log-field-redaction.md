# ADR-0202: Bound host-only log field redaction

- **Status:** Accepted
- **Date:** 2026-12-29

## Context

[ADR-0049](0049-process-logging-through-redaction.md) caps host records at
64 KiB. The producer checked that limit only after serializing and reparsing
the entire sanitized field object, so a dropped record could still allocate
several copies of a large field.

## Decision

- For host-only records, stop writing sanitized fields when they exceed the
  host record budget less the fixed envelope allowance. Check the byte budget
  during traversal, before parsing the sanitized result. Keep the existing
  full envelope estimate, serialized size check, and final secret check.
- Before decoding a host-only field name or scalar, reject raw tokens above
  six times the record cap. A JSON escape can occupy six bytes for a single
  decoded code unit; the allowance accommodates escaped input without giving
  a single token unbounded redaction work. This also rejects exceptionally
  large individual tokens that redaction might otherwise shrink to fit.
- Apply the same redaction to admitted records. Count a rejected record once
  without a diagnostic. Records also routed to stderr, file logging, or the
  session-event bridge retain their existing redaction and delivery path.
