# ADR-0083: Externalize Session Events at Public Boundaries

- **Status:** Accepted
- **Date:** 2026-12-22

## Context

Internal events and receipt payloads support replay and coordination. Public
readers need an event stream without those records or private control fields,
but archive and in-process readers still need the original durable form.

## Decision

- Use one externalizer for detached live delivery, full history, and future
  event-log pages. In-process subscriptions and persistence keep the recorded
  representation. Archives bypass public projection and keep durable receipts.
- Deliver only event types listed as public in the generated visibility
  registry, even when their schema leaves have not landed. Unlisted durable
  records remain stored without becoming public parents. Treat the bridge
  handshakes and unrecognized `model.` events as scratch: they are ephemeral,
  never become durable parents, and never reach public or archive readers.
  Named public model diagnostics keep their existing visibility.
- Build public envelopes without private metadata and strip top-level
  `__galaxy` payload fields, including `user.message`'s
  `__galaxyAttachmentShapes` marker. Public reads accept the current attachment
  shapes without the marker. Durable reads select the legacy attachment shape
  only when the marker is absent, and never fall back to it when the marker
  is present. Durable payload DTOs and builders retain the marker. Do not
  recurse into user-supplied objects. Run
  optional asset resolution before expanding skill references. Only the
  expanded `skill.invoked` leaves the boundary. Only event-log pages remove
  `shell_exit` blocks and omit empty `result.contents`. Keep retained JSON
  values as raw tokens so old records with lone-surrogate escapes remain
  readable.
- Declare the two run receipts in the schema's internal event payload map.
  The existing pipeline validates their required fields and closed
  discriminants without adding public SDK union cases or modifying the
  stable `allOf` record branches.

## Alternatives Considered

Filtering at recording time would lose replay data. Filtering independently
at every transport would let public surfaces disagree on visibility or
payload transformations.

## Consequences

The run driver will emit the receipts. The public history endpoint, page
transport, asset lookup, and archive transport will call these seams as
they land.

## 2026-12-24 Update: Opaque property names

Test the top-level `__galaxy` prefix on decoded UTF-16 code units, even if a
later unit is a lone surrogate. Projection copies the original JSON spelling
of retained names as well as retained values. This also applies when inlining
assets, expanding skill references, or filtering shell exits.
Removing top-level private fields copies each retained member as a single byte
slice, including any whitespace between its name and value.

Property lookups keep the last matching member. If the standard lookup
encounters an undecodable sibling, projection compares names individually and
skips the opaque ones rather than failing the read or dropping the event.

## 2026-12-24 Update: Durable skill-body resolution

Inline bodies are addressed by the SHA-256 of their stored text. If redaction
changed a body before it was stored, a reference to the original text is
rebound at admission to the stored body's ID and length, so the durable log
resolves on its own. References to stored bodies are never repaired.

If no earlier durable inline body has the content ID, or its UTF-16 length
differs from the reference, live delivery drops and reports that event, the
conversation projection skips and reports it, and durable history fails with
JSON-RPC `-32603` (S03-010) and `data.code: "skill_content_unavailable"`,
`data.eventId`, and `data.contentId`.
