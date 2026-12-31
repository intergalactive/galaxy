# ADR-0220: Own attached shells until their process trees drain

- **Status:** Accepted
- **Date:** 2026-12-30
- Slice: P03.109

## Context

[ADR-0193](0193-shell-launch-and-session-manager.md) owns shell IDs and
launches fresh processes. [ADR-0217](0217-shell-environment-and-output-capture.md)
owns the environment, output capture and live output. The same manager and
[execution seam](0096-execution-target-seam.md) now expose attached background
lifecycle and confirmed tree cleanup.

## Decision

- Mode `async` returns once launch is published. A sync wait observes
  completion, explicit promotion, or its injected-clock deadline. Promotion
  and exit arbitrate under the manager lock. Background work belongs to the
  session, not a turn. Shutdown closes admission and joins cleanup.
- A configuration generation change during launch returns the retry result
  only after a late process is disposed. Reusing the affected shell ID then
  rebuilds its settings. Stops use both shell and execution IDs so an old
  request cannot cancel a newer command.
- The background-task list contains attached executions that have not
  released ownership. Its membership changes publish an ephemeral,
  payload-free `session.background_tasks_changed` signal. The manager reads
  the declared session capabilities and the standalone host can also check
  live owning attachments for `system-notifications`. Without the capability,
  consumers poll. With it, completion is pending until acknowledged by read.
  A blocking read defers notification for its execution. Agent-loop delivery
  and model-visible tool markers are separate integrations.
- A read returns accumulated redacted output and the execution state. An
  optional validated ECMAScript matcher visits buffered unread lines, then new
  line commits, case sensitively and with a 100 ms budget per candidate.
  Reads acknowledge output and any pending completion atomically with the
  manager's state snapshot.
- On Unix, the owned supervisor sends SIGTERM and escalates after five
  seconds on the injected clock if the tree has not drained. The Linux
  launcher stays a subreaper; the signal pass uses procfs stat identities
  plus the scoped child listing and validates the identities it signals.
  macOS tracks descendants from parent and group listings; the original
  group and observed descendants must settle before the reserved root is
  reaped. The supervisor never treats an unreadable in-scope process as gone.
- On Windows, the non-breakaway job is terminated while its accounting
  handle stays open. Explicit termination also attempts a bounded `taskkill`
  against the retained root identity. Only zero active job processes proves
  cleanup; utility exit is not proof. The final job close follows confirmation.
  Nonterminal shell input uses the inherited pipe read end with its writer
  closed before launch, so the first read sees EOF.
- An unconfirmed drain reports the remaining observations and does not
  release ownership. A subsequent stop or shutdown can retry confirmation.
  It cannot reuse the shell ID until cleanup is confirmed.

## Interim choices

[intergalactive/galaxy#793](https://github.com/intergalactive/galaxy/issues/793)
tracks acceptable kill-command forms and Windows job ordering. Until decided,
the guard checks recognizable kill commands in command position, including
after known prefixes and in literal shell payloads or command substitutions.
Where it cannot classify invocation syntax, it refuses recognizable kill
names conservatively. It requires literal PID operands, refuses name-based
forms and observed runtime ancestors, and does not resolve runtime-generated
command names or substitute for shell permission analysis. Keeping the job
accounting handle after requesting termination avoids treating job close
alone as proof.

## Consequences

The local target owns process-tree confirmation; the manager only releases
records after the target confirms. This slice does not add detached leases
or register model-visible shell tools.
