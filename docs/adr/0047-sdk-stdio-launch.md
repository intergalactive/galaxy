# ADR-0047: Launch the .NET SDK stdio runtime from validated options

- **Status:** Accepted
- **Date:** 2026-12-19

## Context

P02.19 adds owned stdio launch to the SDK (§4.1–§4.5). Configuration
validation stays free of I/O. The launcher must preserve argument
boundaries, respect the caller's environment choices, diagnose unusable
working directories before spawn and isolate the runtime from terminal signals.

## Decision

- Resolve the explicit runtime path first, reserving the bundled candidate
  for package discovery in P25.04. Do not search `PATH` or consult
  `GALAXY_RUNTIME_PATH`. Resolve a relative explicit path against the caller's
  directory, not the child's configured cwd.
- Emit extra arguments first, then stdio and the SDK launch flags in §4.4
  order. Although §4.4 lists an explicit framing flag only for NDJSON,
  emit it for both modes so an extra argument cannot select a different
  wire format from the SDK. Pass all four secret-store spellings, but do not pass an
  encrypted-store key in this slice. The wrapper still rejects stores other
  than `memory` with S01-040 until their features land.
- Preflight cwd at launch, not construction. Check directory type and
  search/traverse access without enumerating the directory or changing the
  caller's cwd. Use S16-005 for missing/non-directory and S16-006 for access
  failure; the OS still checks cwd at spawn if it changes after preflight.
- Snapshot exactly one environment base. Strip the askpass endpoint, set
  process file logging explicitly, and apply the hexadecimal heap limit when
  supplied. Preserve case on Unix. On Windows sort inherited names ordinally,
  keep the first value per uppercase key, and warn through the SDK logger
  once per collision without logging values.
- Reuse the Unix process-group and descriptor-containment primitive with
  three pipes. On Windows, pass the normalized Unicode environment block
  directly to `CreateProcessW`, give the child its own hidden console, and
  allow only the three stdio handles to be inherited by this child.
  `ProcessStartInfo.Environment` first imports the parent into a
  case-insensitive dictionary and can throw on the exact collisions that
  the SDK is required to resolve.

## Clarifications and follow-up

The SDK does not re-enter the host executable or ship a dedicated supervisor
as in [ADR-0040](0040-launch-time-process-containment.md). In the SDK host,
both ends of each Windows pipe are initially non-inheritable. Only the
three child ends are duplicated as inheritable, after launch preparation.
The SDK passes those duplicates in the handle list and closes them as soon
as `CreateProcessW` returns, including on failure. Windows can still copy a
duplicate to an unrelated child whose inherit-all creation overlaps the
window from the first duplication to the last close. The SDK cannot use
.NET's private process-start lock, and even that lock would not cover
arbitrary native callers.

The retained Windows process handle has terminate and synchronize access.
If termination reports `ERROR_ACCESS_DENIED`, the SDK only treats it as an
already-exited child when the handle signals within the exit budget.
Disposal records a stop failure for the owner instead of throwing it from
cleanup, and always releases the local pipes. The process handle follows the
ownership rule in the 2026-12-29 amendment below.

The spec does not give a catalog string for an absent executable; the SDK
reports a `GalaxyStartupException` explaining how to supply the path. Bundled
discovery and the public start/handshake are not part of this slice.

## Amendment — 2026-12-19 ([#121](https://github.com/intergalactive/galaxy/issues/121))

This supersedes relative executable resolution and the interim missing-runtime
diagnostic. Client construction requires an absolute connection `path` without
checking the filesystem. Launch uses an explicit path as given and never falls
back after a failure; `GalaxyStartupException` retains the operating-system
error. With neither an explicit path nor a bundled candidate, launch fails
before spawn with S16-029 and the running RID, distinguishing glibc from musl
on Linux. Bundled discovery remains deferred.

## Amendment — 2026-12-19 ([#122](https://github.com/intergalactive/galaxy/issues/122))

An encrypted-file descriptor key is now passed as `--secret-store-key fd:<n>`.
Unix launch preserves that descriptor under its original number alongside
the child's stdio; its number must not overlap stdio. Other descriptors are
isolated as described in [ADR-0031](0031-sdk-json-rpc-engine.md). Windows
continues to inherit only the three stdio handles on the explicit list.
The standalone wrapper's supported store types are unchanged.

On Linux, file actions stage the key at fd 3 after mapping stdio, isolate
descriptors starting at 4, then restore the key's configured number and close
fd 3 if it was only temporary. This preserves the number in `fd:<n>` without
scheduling a close for every lower descriptor. If the key's number is at or
above the current soft `RLIMIT_NOFILE`, the SDK refuses before pinning the
key or allocating pipes. It rechecks at pinning and during spawn setup
because the limit may change before either duplication. The SDK never changes
the application's descriptor limits or flags. The decision in
[issue #162](https://github.com/intergalactive/galaxy/issues/162) keeps this
refusal and gives `GalaxyStartupException` the third S16-030 form:
`Cannot start the runtime: key descriptor <n> is at or above the soft descriptor limit`.
The first two forms still report an inheritable descriptor that cannot be
closed in the child and failure to list the open descriptors, respectively.

Resolve descriptor isolation before registering the child working directory.
If libc lacks the spawn working-directory action, report a
`GalaxyStartupException` rather than changing the parent's directory.

## Amendment — 2026-12-29 ([#132](https://github.com/intergalactive/galaxy/issues/132))

Before the connection owns exit observation, Windows teardown waits up to the
existing ten-second termination budget for the process handle to signal, even
when `TerminateProcess` succeeds. An unconfirmed exit records a stop failure
and keeps the process handle; disposal still closes the local pipes and may
retry without closing them again. If startup rollback cannot confirm exit,
it reports the cleanup failure with the startup error. The client retains the
watched child even if it never established a connection. Under
[ADR-0060](0060-sdk-graceful-stop.md), a later stop retries termination within
the existing budget, and a replacement start is refused until exit is
confirmed. Unix cleanup still waits for the child to be reaped.
