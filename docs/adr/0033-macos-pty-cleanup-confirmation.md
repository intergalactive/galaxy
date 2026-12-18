# ADR-0033: macOS PTY cleanup confirmation

- **Status:** Proposed
- **Date:** 2026-12-17

## Context

S3 must confirm macOS PTY cleanup without elevated privileges. Both native
macOS jobs in [run 50183066114](https://github.com/intergalactive/galaxy/actions/runs/50183066114)
failed cleanup confirmation. A system-wide read of full BSD process records
cannot distinguish an unreadable unrelated process from an unreadable
candidate. A root exit status is not a cleanup result.

## Decision

- S3 macOS success is `DarwinReservedGroupAndObservedDescendants`:
  the launch PGID has no member other than the reserved root, the root's
  actual exit status was observed and its direct child was reaped with
  `waitpid`, and no observed descendant is live or of unknown state.
- Keep the root PID reserved with `waitid(WEXITED | WNOWAIT)` through
  confirmation. Check the original group with `proc_listpids(PROC_PGRP_ONLY)`
  independently of per-PID identity reads. Use `PROC_PPID_ONLY` for root and
  known subtree discovery. When the launch owns a private session, use
  `getsid` on the PID list to find candidates in other groups in that session.
  Stdio-only mode does not own its shared session and does not expand into it.
  `getsid` can stop seeing an exiting process before it becomes a zombie.
  If the systemwide prefilter receives `ESRCH`, use `PROC_PIDT_SHORTBSDINFO`
  to distinguish a gone process or zombie from a live or unreadable one.
  Short BSD status needs no same-user check and never retires a tracked PID.
  A failed SID lookup does not prove a candidate gone.
- Keep three separate sets:
  - **Confirmed ownership:** full BSD metadata binds a PID and exact start
    token to the owned group or session, or to an owned parent verified
    around the parent query and at binding. After a matching `getsid`, re-read
    the BSD start token; if it changed or cannot be read, keep the SID hit
    pending rather than attributing it to the first BSD record. Only confirmed
    ownership can authorize per-PID signaling, subject to the rules below.
    A corroborated identity stays tracked if it changes scope. Darwin start
    tokens use wall-clock time and do not establish creation order.
  - **Pending observations:** a trusted kernel group, session or verified
    parent query reported the PID, but current metadata did not corroborate
    ownership. Keep the PID and bind a readable start token only in a scan
    with a fresh membership report. Retiring an old identity does not discard
    a fresh report for the same PID. Full BSD `ESRCH` clears all pending reports
    for that PID; a token mismatch retires only the old token. Pending entries
    authorize no signals.
    A bound pending entry blocks even when later queries omit it; full BSD
    `ESRCH`, a different token, verified zombie state, or corroboration
    resolves it. For a tokenless entry, any readable token resolves the old
    report; without a new report or independent identity evidence, the
    occupant is not attributed to the PTY. Current group or session metadata
    can corroborate membership even when the listings missed the PID. The
    independent reserved-group emptiness check still applies to zombies. An
    unverified parent query makes only that scan unconfirmed.
  - **Capture history:** retain confirmed identities for reporting after
    retirement; history neither authorizes signaling nor blocks confirmation.
    Confirmed identities retire on full BSD `ESRCH` or a different start token.
- Require complete, stable observations of this scope; do not treat listing
  errors, inconclusive candidate metadata, or permission failures as
  absence. If cleanup cannot be confirmed by the deadline, throw
  `PtyCleanupException` with the actual root status if it was observed.
  Keep the reservation for retry if still held. If root exit itself cannot
  be observed, fail without synthesizing a status. Explicit `Dispose` is
  best-effort abandonment, not confirmation.
- This result does **not** certify an arbitrary tree drain. `setpgid` can
  put a job outside the signal scope, and `setsid` can put it outside the
  session observation scope. A known or observable live descendant still
  blocks success; S3 does not signal an unreserved numeric PID. A detached
  and reparented descendant that was never observed may not be discoverable.
  A caller that requires a full tree drain, such as stop or abort, must not
  accept the macOS scoped result as proof. Linux's supervised tree contract
  is unchanged.

## Alternatives Considered

- A signal-zero probe alone does not distinguish the reserved root from
  other group members and is subject to
  [XNU signal-permission and zombie handling](https://github.com/apple-oss-distributions/xnu/blob/d4514f0bc1d3f944c22d92e68b646ac3fb40d452/bsd/kern/kern_sig.c#L1627-L1710).
  It cannot check other groups.
- `KERN_PROC_SESSION` is defined in a header but is not implemented by the
  [XNU sysctl handler](https://github.com/apple-oss-distributions/xnu/blob/d4514f0bc1d3f944c22d92e68b646ac3fb40d452/bsd/kern/kern_sysctl.c#L872-L899).
  The public libproc PID list supports
  [group and parent filters](https://github.com/apple-oss-distributions/xnu/blob/d4514f0bc1d3f944c22d92e68b646ac3fb40d452/bsd/kern/proc_info.c#L405-L425),
  not a session filter. [`getsid`](https://github.com/apple-oss-distributions/xnu/blob/d4514f0bc1d3f944c22d92e68b646ac3fb40d452/bsd/kern/kern_prot.c#L245-L272)
  supplies session membership without the same-user check of full BSD info.
  These lookups are not an atomic tree or session snapshot.

## Consequences

The attached PTY group can be checked without requiring details from
unrelated processes. A live job in another group in the same private session
can block cleanup even after the root exits; the owner may retry once that
job stops. Native macOS x64 and Arm64 evidence is still required: exercise
ordinary owned processes, including reparenting, a job in another group,
and an injected incomplete observation with reservation retention.

## Per-PID BSD and SID decision

The recheck column lists five outcomes in order: **same token / different
token / ESRCH / zombie / unreadable**. When `getsid` does not match, no
recheck is used. The table assumes no other proof of ownership and no
outstanding membership report.

| First full BSD read | SID matches: recheck outcomes | SID differs | SID ESRCH | SID error |
| --- | --- | --- | --- | --- |
| Live, reserved PGID | S / P / R / R / O | O | O | O |
| Live, other PGID | S / P / R / R / U | N | N | N |
| ESRCH | R (all) | R | R | R |
| Zombie | R (all) | R | R | R |
| Unreadable | U (all) | U | U | U |

- **O** = keep independently proven ownership; **S** = own with verified
  session evidence; **P** = pending with the replacement token; **U** =
  unreadable and unconfirmed, with no new token binding.
- **R** = resolve the pending observation without carrying it forward;
  **N** = not a member unless a current report or matching pending token
  requires keeping the first BSD token pending. A confirmed matching
  identity or verified parent query also supplies independent ownership.
- A corroborated descendant confirmed as a BSD zombie is recorded in capture
  history, not published as active. This also applies when the SID recheck
  confirms the same token is now a zombie. The root reservation is unaffected.
- A failed SID recheck never erases independent BSD ownership unless the
  identity is proven gone or replaced. Pending entries are never signal
  targets. The reserved-group check is separate and still applies to
  zombies; a scan can be incomplete even after resolving a PID.

## Open Questions

- How can macOS confirm a full tree drain? Tracked in #40.
- Accepted limit of this scoped confirmation: if identity was unreadable at
  discovery and the PID is reused before the next readable BSD result, a
  tokenless report cannot distinguish the original process from a replacement.
  Without a fresh report we do not block on the readable occupant, even if
  it is the original process and has since escaped the observed scope.
