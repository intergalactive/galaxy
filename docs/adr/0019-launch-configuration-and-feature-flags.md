# ADR-0019: Explicit launch configuration and feature flags

- **Status:** Accepted
- **Date:** 2026-12-18

## Context

One process can host multiple engines. Each engine needs a stable launch
configuration that does not change with the process environment or with the
settings of another engine. Session feature flags can change without altering
the flags used by a model run already in progress.

## Decision

- [LaunchConfiguration](../../src/Galaxy.Base/Configuration/LaunchConfiguration.gs)
  is an immutable value. Ordered collections are copied. The engine installs it
  into a write-once cell before its IDs are published, following
  [ADR-0018](0018-ids-state-scopes-and-cancellation-flow.md). No option means
  in-memory secrets, offline mode disabled, and no explicit log directory.
  The model represents the host-start options (architecture §11.2), not the
  executable's transport switches. The host ID remains an engine-assigned identity. Launch parsing
  and filesystem validation belong to startup; the model does not probe paths
  or derive a home or log directory.
- [OperationalKnobEnvironment](../../src/Galaxy.Base/Configuration/OperationalKnobEnvironment.gs)
  implements the process environment boundary. [ADR-0028](0028-environment-knob-registry.md)
  supplies its allowlist and routes operational reads, including the test-clock
  handshake and its Release rejection, through the typed registry. The .NET
  runtime reads its own GC heap limit. A parameterless redaction trigger
  forwards known secret values only to a set-once process-wide sink. Before the filter is wired,
  the trigger does nothing, and no product code may register a sink. The
  containment layer keeps its inherited environment snapshot private and permits
  access only at the subprocess launch and supervisor handoff sites. An
  [IL gate](../../test/Galaxy.Architecture.Tests/ExplicitConfigurationGuard.gs)
  enforces those call sites and forbids runtime code from reading the
  environment or looking up special folders elsewhere, including through
  delegates. The CLI translates its home and feature-flag environment into
  explicit inputs.
- Core embeds the [flag catalog](../../src/Galaxy.Runtime.Core/FeatureFlags/catalog.txt) (configuration §4.5)
  and parses the four columns directly without reflection-based serialization,
  which preserves trimming and NativeAOT support. Each canonical name has its
  own default and optional aliases. The internal catalog is not a public
  discovery API. Under [ADR-0005](0005-layering-exposure-and-seam-registry.md)
  R3 option 1, an existing typed hook may declare the names it consumes.
  Registration validates and deduplicates those marks. The frozen registry
  exposes only marked metadata in catalog order. Experimental descriptions
  are metadata; any future UI that emits them must follow
  [ADR-0039](0039-tier2-string-catalog-and-test-map.md).
- Sessions use catalog defaults (with experimental mode off unless specified),
  or a host-supplied base map (omitted entries off). The settings map overlays
  that base, then explicit session overrides overlay settings. Names and aliases
  are case-insensitive; a canonical key takes precedence over its alias within
  one input map. Unrecognized names are ignored. Settings loading and policy
  merging are upstream of this API.
- The GitHub Copilot and Claude Agent provider gates are resolved at engine
  creation from built-in defaults and the already-merged runtime settings,
  before any session exists. Session inputs and launch options cannot affect
  them. Session updates replace the immutable map atomically. A model run
  captures a snapshot of the current map and never observes later updates.

## Alternatives Considered

Environment-driven flags and default home paths let unrelated parent processes
change runtime behavior. A mutable process-wide config or flag map would couple
independent engines or alter in-flight model runs. Duplicating the flag table
in runtime code and data would let the two drift. None are used.

## Consequences

Known but unmarked flags still resolve; registration controls discovery, not
evaluation. No provider, flag-override RPC, settings file, redaction engine,
or launch argument parser is activated by this change.
