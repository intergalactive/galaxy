# ADR-0056: Settings precedence and layers

- **Status:** Accepted
- **Date:** 2026-12-19

## Context

User settings may come from several explicitly named roots. A trusted
repository can supply session defaults but cannot weaken managed policy.
Runtime-scope flags must be decided before the first session exists.

## Decision

1. Start with built-in defaults. Load and normalize the machine provider's
   managed settings. For a session, resolve its client-supplied policy against
   that machine snapshot first.
2. Read `settings.json` from every named config source. Earlier sources win
   key by key; present entries, not per-file defaults, participate. Structured
   settings merge by declared field, while opaque values replace. No source
   means no user settings and no data-directory fallback.
3. Discover repository settings only when both discovery and folder trust
   are enabled. Trust defaults to off. Read the following files from the
   session working directory, low to high:
   `.claude/settings.json`, `.claude/settings.local.json`,
   `.galaxy/settings.json`, `.galaxy/settings.local.json`. A host can opt out
   of the Claude files, which contribute only `disableAllHooks`,
   `enabledPlugins`, `extraKnownMarketplaces` and `hooks`. Each file is capped
   at 1 MiB and uses the existing JSONC and repository normalization. Missing
   files contribute nothing; malformed, inaccessible and oversized files
   cannot mask a lower layer.
4. Fold only the allowlist below into the base. Emit structured
   `unsupported-repo-key` diagnostics for other keys; this includes all
   budgets, budget policy and merge pre-approval.
5. Reapply managed controls. Explicit launch or session options override
   ordinary defaults, not managed controls or binding managed model defaults.
   Embedded startup resolves logging before staging sinks. Proxy mode is
   launch-only and defaults to `environment`; the runtime ignores file values.

| Allowlist | Between repository files | When folding into the base |
| --- | --- | --- |
| `includeCoAuthoredBy`, `model`, `effortLevel`, `contextTier`, `disableAllHooks` | Higher wins | Repository wins |
| `respectGitignore` | Higher wins | Repository may enable, never disable; absent base counts as `true` |
| `deniedUrls`, `disabledMcpServers`, `disabledSkills` | Higher list wins | Union |
| `enabledPlugins`, `extraKnownMarketplaces` | Union by entry, higher wins | Union by entry, then restamp managed entries |
| `hooks` | Append event lists, low to high | Append repository lists to base lists |
| `permissions.disableBypassPermissionsMode`, `permissions.disableAssistedPermissionsMode` | Merge allowlisted fields only | Merge fields; any present `disableBypassPermissionsMode`, including an unrecognized value, disables bypass |
| `strictKnownMarketplaces` | Higher wins | Base wins if present |
| `verifier.rules`, `verifier.formatters` | Higher list replaces, including an empty list | Union by name, base entries first |
| `skillDirectories`, `agentDirectories`, `instructionDirectories`, `hookDirectories` | Most specific file that supplies each list wins | Append checkout-relative paths, rejecting malformed Unicode, absolute paths and lexical escapes |

Repository and local write targets are `.galaxy/settings.json` and
`.galaxy/settings.local.json`. Model and effort shadowing report the path of
the highest participating Galaxy file that supplies the key. Neither shadow
inspection nor ordinary discovery uses a separate host filesystem probe.
Writes use the existing transactional settings store.

The optional `RepositorySettingsReader` registration seam returns bytes only
for one named path and reads at most the caller's cap plus one byte to detect
oversize. No direct filesystem fallback is allowed. The execution layer will
provide the reader, including filesystem containment; the tests register a
recording reader. Trust and lexical directory checks do not replace containment
when a consumer opens a path. User startup snapshots can use the existing
atomic-file read helper; they do not acquire a cross-process lease or publish
anything. Settings changes after startup are not an implicit runtime reload.

The optional `DiscoveryManagedSettingsProvider` seam supplies an already
resolved machine snapshot and the sources found. Each engine snapshots the
source descriptors and reports them in `connect.runtimeConfiguration`.
Machine values win client conflicts by field; flags, plugins and marketplaces
merge by entry. Managed URL and MCP allowlists, permission allow/limit
rules, strict marketplaces and GitHub pre-approval narrow by intersection
between machine and client, then take precedence over ordinary settings.
Managed URL and MCP denials and permission ask/deny rules accumulate and are
reapplied, as are IFC sink patterns, path additions and content exclusions.
Managed plugin and marketplace entries, shell shortcut and registry URL are
restamped, including empty values. The sandbox composes a floor:
force-on bits use OR, permission bits use AND, path grants intersect and
denials union; process egress prefers `none`, then `devRegistries`, then `open`.
An empty host list produced by intersecting restrictive lists denies all
rather than reverting to an unrestricted list.
Managed effort and context accompany the managed startup model rather than
being independent defaults; enforcement binds that model and its paired
values. Machine discovery and the policy consumers remain separate.

The runtime passes boolean settings to the existing catalog evaluator after
mapping the memory, tool-search and context-management settings. Bare boolean
`memory` is shorthand for `memory.enabled`. Flag names are canonicalized in
each settings layer before merging. Within one layer a canonical name beats
its aliases; between layers only precedence matters. `enabledFeatureFlags`
takes precedence over the mappings, and explicit
session flag overrides apply last. The runtime provider gates are evaluated
once per engine from defaults and the merged startup settings only; session
and environment overrides cannot change them.

## Alternatives considered

- Merge individual files' effective defaults. Rejected: an earlier absent
  field would mask a later explicit field.
- Use direct filesystem discovery without a reader. Rejected: this would
  bypass the execution layer's containment boundary.
- Flatten policy into ordinary settings. Rejected: repository and client
  overrides could weaken managed restrictions.
- Recompute provider gates per session. Rejected: server-scope consumers
  need one stable answer independent of individual sessions.

## Consequences

The repository allowlist does not grant authority to unknown or future keys.
Only verifier entries with a name participate in the named union. Where list
patterns overlap but do not match literally, intersections keep exact
members only; broadening a grant based on an inferred pattern relationship is
not allowed at this layer. The optional seams leave repository reads and
machine discovery inactive when no provider is registered. Folder-trust
wiring, managed source implementations, and provider gate-off behavior are
not part of this decision.
