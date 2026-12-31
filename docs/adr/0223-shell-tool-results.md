# ADR-0223: Expose attached shell tools with stable result markers

- **Status:** Accepted
- **Date:** 2026-12-30
- Slice: P03.115

## Context

[ADR-0193](0193-shell-launch-and-session-manager.md),
[ADR-0217](0217-shell-environment-and-output-capture.md), and
[ADR-0220](0220-attached-shell-lifecycle.md) own process launch, capture, and
attached lifecycle. This slice exposes those operations to the active
platform's built-in tool family without changing ownership or bypassing the
execution-target seam.

## Decision

- Register Bash or PowerShell, not both, with ordered run/read/stop/list
  schemas. Validate before the kill-command guard, then request `shell`
  permission before binding the current session working directory or
  spawning. The other three tools do not request permission.
- Keep attached process ownership and notification acknowledgment in the
  manager. It distinguishes an explicit background promotion from an expired
  wait. `read_*` observes new output, completion, or a case-sensitive `until`
  match; the existing matcher has a 100 ms budget per line.
- Keep marker spelling, punctuation and invariant numeric formatting in
  one formatter; catalog the numbered strings. Returned exit codes do not
  turn an otherwise successful process exit into a tool failure. Use the
  structured shell ID and the existing `shell_exit` content shape for exit
  results. Put shell mode, sandboxed status and applicable error category on
  the execute-tool span.

## Interim choices

[intergalactive/galaxy#818](https://github.com/intergalactive/galaxy/issues/818)
tracks the attached-shell edge cases:

- The fixture may approve the `shell` request. The live route fails closed
  until the session permission responder is wired. It never silently
  approves. When wiring the responder, build the existing
  `Galaxy.Runtime.Tools.ShellPermissionRequest` rather than extending the
  fixture-only `ShellToolPermission`. The real request must carry §4.8's
  `commands`, `possiblePaths`, `canOfferSessionApproval`, and sandbox fields
  for remembered approvals. Until detached execution lands, reject async
  detach rather than start an attached process instead. Sync `detach` has
  no effect; PTY is neither offered nor launched. Invalid PTY combinations
  still return the specified validation message.
- A first read of an unreported exit can return its output and completion
  marker; a later read gives the classified ended result. A repeated stop
  of an explicitly stopped command is successful. Other nonrunning IDs
  return classified results with the session list. A blocking read without
  `until` can return early for unread output. The list escapes command line
  breaks to preserve its two-line format.
- Omit the output separator if no nonblank output is present. Use at most
  1,024 UTF-16 code units for the redacted exit preview without splitting
  surrogate pairs. `outputTruncated` indicates an incomplete preview or
  capture; `outputFilePath` is null until shell spill attribution lands.
  Categories identify invalid input, kill guard, permission, unsupported
  launch, working-directory, busy, reconfiguration, execution, ended and
  unknown-ID cases. Outside the future cache-aware cap, reject delays not
  representable by the underlying nonnegative timer.
- The tag index omits the bracketed shell results required by the shell
  contract. Until [intergalactive/galaxy#829](https://github.com/intergalactive/galaxy/issues/829)
  is resolved, the local index lists the `<command` and `<shellId:` prefixes
  and the `<no active shell sessions>` and `<no current command>` literals
  as shell-tool markers, not XML tags or replay removals. The catalog builds
  these markers without changing their text; the numbered promotion marker
  remains in the interface string catalog.

## Alternatives Considered

- Reuse a static host working directory: this would ignore placement changes
  and could launch in the wrong workspace.
- Implement polling, regex matching or process cleanup in the tool layer:
  this would duplicate the manager and risk losing output or ownership on
  races.

## Consequences

The command family shares one session's shell records across calls, and
output consumers can parse stable markers and inspect exit metadata. Detached
leases, PTY input, shell safety analysis, sandboxing, host-slot admission,
and shell-specific large-output handling remain separate work.
