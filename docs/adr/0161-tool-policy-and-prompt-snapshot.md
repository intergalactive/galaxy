# ADR-0161: Compose the Tool Policy and Prompt Together

- **Status:** Accepted
- **Date:** 2026-12-27

## Context

A session must explicitly say which tools it permits. The current tool
instructions and the tool definitions sent to the model must describe the
same offering, even when tool inputs change between requests.

## Decision

Compose ordered built-in, MCP, and external candidates before publishing the
prompt. Apply overrides, session allow and deny selectors, then agent selection.
Snapshot the tool-handler seam's MCP candidates only when constructing a new
session, after checking for adoption. Fingerprint those inputs alongside the
policy and model tool facts. A prepared-prompt
cache miss composes the definitions and built-in instruction blocks together.
Instructions go in the dynamic system block; backend-specific projection still
happens at request time.

Emit configuration diagnostics as ephemeral session information. Warm-resume
and child narrowing share a pure helper. The warm-resume handler is unchanged.
When overlapping MCP selectors cannot be represented as a flat entry without
widening either policy, the helper drops the ambiguous overlap pending
[intergalactive/galaxy#587](https://github.com/intergalactive/galaxy/issues/587).

## Update — 2026-12-27

The decision in intergalactive/galaxy#587 supersedes the flat intersection
above (spec 08 §6.5). Keep each allowlist as a separate clause and require
the same concrete tool to match all clauses, with exclusions taking
precedence. For MCP, test every clause against the same server identity and
actual tool name. Discovery supplies unfiltered candidates; recompose the
offered tools and prompt as their catalog or the exact policy changes.
Live-ID create refreshes `activeTools` from the same catalog snapshot path
without reconstructing the session. An allowlist already implied by the
live policy adds no clause or prompt cache key input. The flat report
still considers supplied entries first. Containment can rule out an MCP
tool by name across clauses but does not assume distinct server selectors
cannot be aliases.
Flat reports keep only whole entries provably covered by every clause, and
do not govern discovery, child inheritance, or enforcement.
