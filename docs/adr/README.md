# Architecture Decision Records (ADRs)

This directory records the durable architectural, design, and toolchain decisions
for Galaxy.

## Governance Rule

Every pull request that introduces, revises, or supersedes an architectural,
design, protocol, security, build, or toolchain decision **must** add a new ADR
or update the affected ADR's status and cross-references in the same PR.

## Naming and File Layout

- Files are numbered sequentially with four zero-padded digits and kebab-case
  titles: `NNNN-short-descriptive-title.md` (for example,
  `0001-dotnet-11-and-gsharp-toolchain.md`).
- Accepted ADRs are immutable in spirit: when a decision changes, add a new ADR
  that supersedes the old one, update the old ADR's `Status` to
  `Superseded by ADR-NNNN`, and update the index table below.

## Index

| ADR | Title | Status | Date |
| --- | --- | --- | --- |
| [0001](0001-dotnet-11-and-gsharp-toolchain.md) | .NET 11, G# SDK Toolchain, Layering, and Trim/AOT Discipline | Accepted | 2026-12-16 |
| [0002](0002-deterministic-test-harness-and-clock-hook.md) | Deterministic Test Harness, Controllable Clock, and Release-Stripped Clock Hook | Accepted | 2026-12-16 |
| [0003](0003-build-identity-and-ci-matrix.md) | Central Version Source, Compile-Time Build Identity, OS-Matrix CI, and Spike Governance | Accepted | 2026-12-16 |
| [0004](0004-ci-minute-discipline-and-pr-gating.md) | CI Minute Discipline and PR Gating | Accepted | 2026-12-17 |
| [0005](0005-layering-exposure-and-seam-registry.md) | Layering, Core Exposure, and the Registration Seam Registry | Accepted | 2026-12-17 |
| [0006](0006-contract-schema-bundle-and-lint.md) | Contract Schema Bundle and Lint | Accepted | 2026-12-17 |
| [0007](0007-generated-contracts.md) | Generated G# Contracts and Open Wire Unions | Accepted | 2026-12-17 |
| [0008](0008-executors-owned-tasks-and-async-discipline.md) | Executors, Owned Tasks, and Compiled Async-Discipline Gates | Accepted | 2026-12-17 |
| [0010](0010-replay-request-normalizers.md) | Replay Request Normalizers | Accepted | 2026-12-17 |
| [0011](0011-schema-compat-and-golden-gates.md) | Schema Compatibility and Generated-Code Golden Gates | Accepted | 2026-12-17 |
| [0012](0012-concurrency-patterns-p1-to-p5.md) | Concurrency Patterns P1–P5 | Accepted | 2026-12-17 |
| [0013](0013-conformance-scenario-format-and-runner.md) | Conformance Scenario Format and Runner | Accepted | 2026-12-17 |
| [0014](0014-event-envelope-persistence-and-stability.md) | Event Envelope, Persistence and Stability | Accepted | 2026-12-17 |
| [0015](0015-concurrency-patterns-p6-to-p10.md) | Concurrency Patterns P6–P10 | Accepted | 2026-12-17 |
| [0016](0016-scripted-peer-and-wire-tier.md) | Scripted Peer and Wire-Tier Conformance Harness | Accepted | 2026-12-17 |
| [0017](0017-event-union-record-checks-and-lifecycle-events.md) | Event Union, NativeAOT Record Checks, and Lifecycle/Diagnostic Events | Accepted | 2026-12-17 |
| [0018](0018-ids-state-scopes-and-cancellation-flow.md) | IDs, State Scopes, and Cancellation Flow | Accepted | 2026-12-17 |
| [0019](0019-launch-configuration-and-feature-flags.md) | Explicit launch configuration and feature flags | Accepted | 2026-12-18 |
| [0021](0021-redaction-filter-and-sink-canary.md) | Redaction Filter and Sink Canary | Accepted | 2026-12-18 |
| [0022](0022-protocol-classifier-outbound-writer-and-limits.md) | Shared JSON-RPC Classifier, Outbound Writer, and Limits | Accepted | 2026-12-17 |
| [0023](0023-dotnet-sdk-options-validation-and-errors.md) | .NET SDK Package, Options Validation, and Errors | Accepted | 2026-12-18 |
| [0024](0024-content-length-and-ndjson-framing.md) | Content-Length and NDJSON framing | Accepted | 2026-12-18 |
| [0025](0025-dotnet-conformance-driver-shell.md) | .NET Conformance Driver Shell | Accepted | 2026-12-18 |
| [0026](0026-host-event-delivery.md) | Host Event Isolation and Delivery Acknowledgement | Accepted | 2026-12-17 |
| [0027](0027-generated-router-and-native-handler-registry.md) | Generated Router and Native Handler Registry | Accepted | 2026-12-18 |
| [0028](0028-environment-knob-registry.md) | Environment Knob Registry | Accepted | 2026-12-18 |
| [0029](0029-wrapper-argument-parser-and-diagnostics.md) | Wrapper argument parser and diagnostics | Accepted | 2026-12-18 |
| [0030](0030-request-pipeline-admission-and-errors.md) | Request Pipeline, Admission, and Error Mapping | Accepted | 2026-12-18 |
| [0031](0031-sdk-json-rpc-engine.md) | .NET SDK JSON-RPC engine | Accepted | 2026-12-18 |
| [0032](0032-shared-atomic-file-writer.md) | Shared atomic file writer | Accepted | 2026-12-17 |
| [0033](0033-macos-pty-cleanup-confirmation.md) | macOS PTY cleanup confirmation | Proposed | 2026-12-17 |
| [0034](0034-wire-request-cancellation-and-callbacks.md) | Wire request cancellation and callbacks | Accepted | 2026-12-19 |
| [0035](0035-s11-sqlite-lock-wait-cancellation.md) | Make S11 timed SQLite lock waits cancellation-aware | Accepted | 2026-12-17 |
| [0036](0036-structured-p00-exit-verdicts.md) | Structured P00 exit verdicts | Proposed | 2026-12-17 |
| [0037](0037-conservative-string-literal-codegen.md) | Conservative String Literal Codegen | Superseded by ADR-0041 | 2026-12-17 |
| [0038](0038-s7-sidecar-build-form-measurements.md) | Measure both S11 build forms on the same runner | Accepted | 2026-12-17 |
| [0039](0039-tier2-string-catalog-and-test-map.md) | Tier-2 String Catalog and Test Map | Accepted | 2026-12-17 |
| [0040](0040-launch-time-process-containment.md) | Launch-time process containment | Accepted | 2026-12-18 |
| [0041](0041-contract-schema-authoring-profile.md) | Contract Schema Authoring Profile | Accepted | 2026-12-18 |
| [0042](0042-spike-workflows-run-on-toolchain-changes.md) | Spike workflows run on toolchain changes, not product changes | Accepted; superseded in part by ADR-0054 | 2026-12-18 |
| [0043](0043-connection-teardown-and-quiescence.md) | Connection teardown and callback quiescence | Accepted | 2026-12-19 |
| [0044](0044-core-server-queries.md) | Core server queries | Accepted | 2026-12-19 |
| [0046](0046-connection-handshake.md) | Connection handshake and experimental admission | Accepted | 2026-12-19 |
| [0047](0047-sdk-stdio-launch.md) | Launch the .NET SDK stdio runtime from validated options | Accepted | 2026-12-19 |
| [0048](0048-standalone-host-boundary.md) | Standalone host boundary | Accepted | 2026-12-19 |
| [0049](0049-process-logging-through-redaction.md) | Process logging through redaction | Accepted | 2026-12-19 |
| [0050](0050-server-shutdown.md) | Engine server shutdown | Accepted | 2026-12-19 |
| [0051](0051-embedded-host-start.md) | Embedded host start and launch validation | Accepted | 2026-12-19 |
| [0052](0052-standalone-stdio-executable.md) | Standalone stdio executable | Accepted | 2026-12-19 |
| [0053](0053-advisory-lock-and-global-state.md) | Advisory file locks and GlobalState | Accepted | 2026-12-19 |
| [0054](0054-ci-gate-phase-exit-and-scheduled-failures.md) | One CI gate, phase exits, and scheduled failure reporting | Accepted | 2026-12-19 |
| [0055](0055-settings-loading-and-schema.md) | Settings Loading, Normalization, and Schema | Accepted | 2026-12-19 |
| [0056](0056-settings-precedence-and-layers.md) | Settings precedence and layers | Accepted | 2026-12-19 |
| [0057](0057-sdk-start-and-force-stop.md) | .NET SDK startup and forced shutdown | Accepted | 2026-12-20 |
| [0058](0058-connection-token-admission.md) | Connection-token admission | Accepted | 2026-12-20 |
| [0059](0059-standalone-startup-environment.md) | Standalone startup environment | Accepted | 2026-12-19 |
| [0060](0060-sdk-graceful-stop.md) | .NET SDK graceful stop and stdio write loss | Accepted | 2026-12-20 |
| [0061](0061-standalone-tcp-listener.md) | Standalone TCP listener | Accepted | 2026-12-20 |
| [0062](0062-sdk-tcp-and-external-connections.md) | .NET SDK TCP and external runtime connections | Accepted | 2026-12-20 |
| [0063](0063-pinned-startup-benchmarks.md) | Pinned startup benchmarks | Accepted | 2026-12-20 |
| [0064](0064-wire-scenarios-and-idle-start.md) | Wire scenarios and idle startup checks | Accepted | 2026-12-20 |
| [0065](0065-session-routing-and-lock-ownership.md) | Session Routing and Lock Ownership | Accepted | 2026-12-20 |
| [0066](0066-canonical-provider-conversation.md) | Canonical provider conversation and replay boundaries | Accepted | 2026-12-20 |
| [0067](0067-engine-network-admission-and-fetch.md) | Engine network admission and shared fetch | Accepted | 2026-12-20 |
| [0068](0068-session-event-recording-and-publication.md) | Session Event Recording and Publication | Accepted | 2026-12-20 |
| [0069](0069-provider-http-client.md) | Provider HTTP client on engine fetch | Accepted | 2026-12-20 |
| [0070](0070-in-process-event-subscriptions-and-order-goldens.md) | In-process Event Subscriptions and Order Goldens | Accepted | 2026-12-22 |
| [0071](0071-cross-wire-tool-and-reasoning-policies.md) | Cross-wire tool and reasoning policies | Accepted | 2026-12-22 |
| [0072](0072-provider-config-and-static-credentials.md) | Provider configuration and static credentials | Accepted | 2026-12-22 |
| [0073](0073-live-event-emission-and-message-completion.md) | Live Event Emission and Message Completion | Accepted | 2026-12-22 |
| [0075](0075-built-in-model-catalog.md) | Built-in model catalog | Accepted | 2026-12-22 |
| [0076](0076-provider-routing-and-planning.md) | Provider routing and planning | Accepted | 2026-12-22 |
| [0077](0077-model-catalog-lookup.md) | Model catalog lookup | Accepted | 2026-12-22 |
| [0078](0078-model-policy-profiles.md) | Model policy profiles and build | Accepted | 2026-12-22 |
| [0079](0079-turn-loop-contracts.md) | Turn-loop configuration and state | Accepted | 2026-12-22 |
| [0080](0080-provider-dispatch-and-attempts.md) | Provider dispatch and HTTP attempts | Accepted | 2026-12-22 |
| [0081](0081-ci-publish-matrix-and-time-budget.md) | PR publish matrix and CI time budget | Accepted | 2026-12-22 |
| [0082](0082-model-slots-and-provider-origin.md) | Model slots, client capabilities, and provider origin | Accepted | 2026-12-22 |
| [0083](0083-externalize-session-events-at-public-boundaries.md) | Externalize session events at public boundaries | Accepted | 2026-12-22 |
| [0084](0084-explicit-session-provider-context.md) | Explicit session provider context | Accepted | 2026-12-22 |
| [0085](0085-turn-loop-and-cancellation.md) | Turn loop and cancellation | Accepted | 2026-12-22 |
| [0086](0086-request-goldens-and-prompt-contracts.md) | Request goldens and prompt-contract checks | Accepted | 2026-12-22 |
| [0087](0087-conversation-event-projection.md) | Conversation event projection | Accepted | 2026-12-22 |
| [0088](0088-reasoning-effort-and-adaptive-thinking.md) | Reasoning effort and adaptive thinking | Accepted | 2026-12-22 |
| [0089](0089-shared-provider-transport.md) | Shared provider transport primitives | Accepted | 2026-12-22 |
| [0091](0091-model-catalog-record-and-synthesis.md) | Model catalog record and metadata synthesis | Accepted | 2026-12-22 |
| [0092](0092-tool-vocabulary-and-component-boundaries.md) | Tool vocabulary and component boundaries | Accepted | 2026-12-22 |
| [0096](0096-execution-target-seam.md) | Execution target seam | Accepted | 2026-12-22 |
| [0097](0097-session-directory-and-loopback-tcp.md) | Session directory terminology and loopback-only plain TCP | Accepted | 2026-12-22 |
| [0098](0098-live-session-state-and-lifecycle.md) | Live session state and lifecycle | Accepted | 2026-12-22 |
| [0100](0100-tool-results-and-permission-gate.md) | Tool results and the permission gate | Accepted | 2026-12-22 |
| [0105](0105-unified-diff.md) | Unified diff | Accepted | 2026-12-23 |
| [0107](0107-token-estimate-and-context-budget.md) | Token estimate and context budget | Accepted | 2026-12-22 |
| [0108](0108-environment-proxy-routing.md) | Environment proxy routing and Basic authentication | Accepted | 2026-12-23 |

## Template

Copy this structure when creating a new ADR:

```markdown
# ADR-NNNN: Short Descriptive Title

- **Status:** Proposed | Accepted | Superseded by ADR-XXXX | Deprecated
- **Date:** YYYY-MM-DD

## Context

Describe the problem, constraints, and forces motivating the decision.

## Decision

State the decision clearly and concretely, including invariants and enforcement
mechanisms.

## Alternatives Considered

List viable alternatives and why each was not chosen.

## Consequences

Document positive outcomes, trade-offs, operational requirements, and follow-up
work.
```
