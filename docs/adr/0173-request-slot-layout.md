# ADR-0173: Request slot layout

- **Status:** Accepted
- **Date:** 2026-12-27

## Context

Spec 18 §2.1–§2.3 and spec 05 §5.6 distinguish the current run's prepared
messages from projected history and earlier turns in the same run. The
runtime already prepares and publishes user messages before the turn and
retry loops; provider history preparation already performs wire adaptation.

## Decision

- Build the canonical request in A → G order before provider adaptation.
  Keep B, D2–D4, D5N, F2, F3 and G1–G3 as reserved positions with no
  placeholder messages on the wire. Allow F1 without producing its
  content in this slice. Use `D5N` for the notification primary and `P`
  for unslotted pre-request messages.
- Use the prepared system prefix for A. Classify prior chat as C, the
  prepared batch as D1 and D5, and same-run turn results as E. Attribute
  the projected messages during the existing publication path, with a
  private run marker so retries reuse the prepared D objects and a new
  run sees them as C. An empty continuation contributes no D messages.
- Keep slot attribution out of durable events and provider JSON. Keep the
  existing emission order, Anthropic continuation check, and outgoing
  tool-pair repair. Tool results take the owning call's slot only in the
  outgoing copy. Projection preserves the result instances that the
  completion matcher uses to replace provisional matches.
