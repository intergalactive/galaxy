# ADR-0228: Patch live session options and version working-directory changes

- **Status:** Accepted
- **Date:** 2026-12-31
- Slice: P03.111

## Context

Live options must preserve omitted values and avoid rewriting saved preferences.
The session needs a usable working directory before repository discovery finishes.
Repository discovery can be slower than a subsequent directory change.

## Decision

- Add a session-scoped option patch and directory read/write methods. The patch
  planner compares requested values with live state, separates state-only changes
  from effects, and uses the create-time tool validators. Subagent tool filters
  remain inside the inherited ceiling. `codeIndex` is not mutable. Create and
  warm resume validate shared live inputs before storing them.
- Keep the working directory in the live route (initially the supplied directory
  or the host's directory). Validate changes on the selected execution target.
  Serialize updates and context events through the session state writer, but do
  not hold it while Git runs. A directory transition publishes the new cwd with
  `pendingGitContext: true` and clears the old Git context. A refresh may publish
  its settled result only if its persist version is still current.
  Warm resume reports the current snapshot without restarting Git discovery.
  A notification failure is logged without rejecting an already committed patch.
- Use the [shared Git runner](0221-contained-git-runner.md) on the target selected
  for the new cwd. Local discovery uses an absolute Git executable from the host
  launch environment and a private empty hooks directory. It does not fetch or
  invoke a shell. The remote query reads local configuration without includes.
  Publish cwd alone if Git is unavailable, or if the directory
  is not in a worktree. Only publish repository identifiers for recognized
  hosting URLs, never raw remotes. Nonlocal targets can add Git provisioning
  without altering the version fence.
- Keep target selection per path. There is no session-wide immutable Git root.
  Multi-folder workspace resolution, on-disk writeback and cold resume are
  separate work. The P03 endpoint validates MCP merge modes without merging
  MCP state.

## Alternatives Considered

- Blocking every change on its Git refresh would prevent a newer request from
  superseding a slow or unavailable repository probe.
- A mutable cwd plus independent mutable Git fields could expose metadata from
  the old directory or publish a stale settled event after the new transition.

## Consequences

Consumers can use cwd immediately and wait for the settled event when they need
Git metadata. A superseded refresh publishes no settled result. Live option
values stay in memory; model, reasoning, and context-tier changes are replayable
conversation events.

[intergalactive/galaxy#849](https://github.com/intergalactive/galaxy/issues/849)
tracks whether the wire should carry explicit present/defined key sets. Until
then, derive both sets from JSON members, preserving explicit null where the
field permits it. The two sets remain separate in the planner.
