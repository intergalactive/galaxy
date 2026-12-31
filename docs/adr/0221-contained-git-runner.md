# ADR-0221: Run runtime Git operations through the execution target

- **Status:** Accepted
- **Date:** 2026-12-30
- Slice: P03.110

## Context

Runtime VCS operations need Git without an agent shell, inherited Git state,
or repository hooks. The same runner must work for different working
directories and workspace members.

## Decision

- `Galaxy.Base` owns argv construction, environment, deadlines, output,
  failure classification, and probes. The runtime binds it to the
  [execution target](0096-execution-target-seam.md), which owns launch and
  confirmed process-tree cleanup. Root and working directory are per call;
  neither the runner nor its repository probes directly access host files.
- The runtime supplies commands and fixed arguments. Variable refs and
  paths are separate operands. The runner rejects option-like operands
  before launch and inserts `--` before the first path, preserving operand
  order (including a ref after a worktree path). `GIT_LITERAL_PATHSPECS=1`
  prevents glob or magic interpretation by commands that take pathspecs.
  Worktree path arguments are not pathspecs.
- The runner reads registered environment knobs at launch. Explicit caller
  additions can set `GIT_DIR`, temporary index or store variables, but
  cannot replace prompt settings or supersede the final hardening entries
  with `GIT_CONFIG_PARAMETERS`. Git gets EOF on stdin and no-op editors.
  Every call points `core.hooksPath` at an empty directory; `commit`
  uses `--no-verify` and `--no-gpg-sign` so runtime commits do not start a
  signing agent. Where Git is old or its
  version is still unknown, the runner uses empty `core.fsmonitor` (disabled
  on old and current Git); it also passes hardening as `-c` options when
  `GIT_CONFIG_COUNT` might not be supported.
- A call has at most 120 seconds to launch and finish, using an injected
  clock for the deadline. The runner does not return until the target
  confirms containment cleanup. A cleanup failure is distinct from a
  timeout, cancellation, launch failure or nonzero exit. The two output
  streams drain concurrently and retain bounded, independent prefixes.

## Interim choices

[intergalactive/galaxy#820](https://github.com/intergalactive/galaxy/issues/820)
tracks the following choices:

- The target owner provisions the trusted executable and a private empty
  hooks directory outside the workspace. The adapter checks for a directory
  with no entries before launch. The initial environment reads only
  `PATH`, `HOME`, `USERPROFILE` and `SystemRoot` before adding explicit
  variables and hardening entries.
- Keep the first 1 MiB per stream and decode as UTF-8. Report truncation
  separately on each stream and do not accept truncated probe output.
- Cache the first successful version per runner and successful facts per
  reported root, with aliases for queried working directories. A runner
  belongs to one target and executable; replace it if repository topology
  is replaced at the same path. Only an explicit configured-bare probe
  can open a bare root; its cached facts cannot satisfy ordinary worktree
  discovery. A discovery refusal is returned without retrying as bare.
  Main-worktree probes require Git 2.36 or later and use NUL-delimited
  porcelain; legacy porcelain can report a path with an ambiguous newline.
- The runner bounds individual invocations; a multi-command checkout
  workflow must enforce its own 120-second aggregate deadline.

## Alternatives Considered

- Run Git through the shell manager. Shell expansion and the shell's baked
  environment are not appropriate for runtime-owned operands and state.
- Cache a single repository in each runner. Changing directories and
  multi-member workspaces would then require rebuilding the routing layer.

## Consequences

No model-facing tool or workspace selection policy is added here. The
callers will supply the selected target and member directory. This is Git
launch hardening, not a sandbox: operations such as checkout still use
Git's configured filters under the target's applicable policy.
