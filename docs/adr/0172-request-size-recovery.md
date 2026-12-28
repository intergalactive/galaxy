# ADR-0172: Request size limits and recovery

- **Status:** Accepted
- **Date:** 2026-12-27

## Context

Providers publish different payload limits. A 400 or 413 may also be the
first indication of a lower host limit. Size recovery must share the
logical turn's retry budget and must not change durable conversation
history.

## Decision

- Keep the provider limits and their check date as data. Measure the
  serialized JSON body, not tokens or source attachment bytes. Use known
  route body caps for the Chat and Messages guard, including the 32 MB
  Claude Platform on AWS, Anthropic-managed Google Cloud, and Foundry hosts.
  Don't guess a limit for a custom host. Routes that cannot yet dispatch do not
  become available because their limit is recorded. Item-level image and file limits are
  reference data here; this guard applies to total body bytes.
- Try inline image downscaling, historical attachment omission, then
  historical reasoning omission on the outgoing projection. An admitted
  pre-send recovery waits one second and reports S06-089. Only schedule a
  retry when the measured candidate is smaller and fits; combine earlier
  reductions if necessary and name the action that brought it under the
  limit. If no candidate fits, leave the request to the provider. In
  particular, send oversized text-only Chat without changing it.
- After a physical 400 or 413 with binary parts, seek a smaller
  representation at 30,000,000 bytes, then at 20,000,000 bytes. Keep the
  smallest fitting prefix omission of eligible attachments in history
  order. Select the capped set of images before shaping, so an omission
  cannot pull a different image into a size probe. The ordinary final retry
  omits historical binaries before the cap so freed slots can admit current
  images. Skip a stage when no changed body fits. Use the same processor
  delay and shared recovery credit as
  other request-changing retries.
- The shared history transformation defines historical as preceding the
  latest user group, never request-only input. Do not omit current inputs,
  edit signed or hosted tool replay blocks, or break call/result pairing.
  If attachment omission leaves no visible user content, insert a short
  placeholder so Anthropic does not merge the surrounding assistant turns.
  Size reductions are local to the retry sequence. Upload timeout remains
  separate: a recognized timeout's first retry must keep the exact
  outgoing body on a fresh connection, before any historical omissions.

## Consequences

- The downscaling seam accepts a deterministic inline-image replacement, keeping its
  metadata. No P03 image codec is available; production skips this step
  unless a resizer is supplied. Remote URLs are not fetched. P08 owns
  image validation and resizing as well as Responses-specific recovery.
- A protected attachment can keep a request too large to recover. The
  provider's error is then surfaced by the existing retry policy; forced
  compaction is separate.
- CI reports recovery time, allocation and cold start. PR probes are
  advisory. The nightly gate applies +10% p50 and +15% p95 once reviewed
  pinned baselines are available.
