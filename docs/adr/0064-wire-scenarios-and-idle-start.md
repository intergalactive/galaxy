# ADR-0064: Wire scenarios and idle startup checks

- **Status:** Accepted
- **Date:** 2026-12-20

## Context

The transport and SDK startup paths are available before the session and
networking features that will use them. The protocol checks need a durable,
data-driven form that runs on each CI OS without waiting for real deadlines.
Idle stdio should not open a listener or connection, start a child, discover
configuration through an unregistered knob, or scan the workspace.

## Decision

Run the checked-in wire suite through the .NET driver and contained runner
from the existing conformance test project. The build-and-test matrix runs
that project on each OS. Keep the existing runner self-tests separate.
Set a five-second operation deadline for the wire matrix using
`--step-timeout-ms`; report the scenario ID and step on timeout without
waiting for the suite's 60-second watchdog.
Only an explicit step timeout caps an `observe` step's `withinMs`.
The runner provisions a private data directory for each scenario: mode
`0700` on Unix and an explicit ACL protected from parent inheritance on
Windows. The real runtime must accept the directory before the
launch-refusal scenario can exercise the bind diagnostic.

The wire driver runs the real framed dispatcher over NDJSON pipes. A small
native fixture provides a known session, an effect counter and barriers to
hold requests without sleeps. SDK scenarios call the .NET SDK and exchange
frames with a pipe-backed child; launch refusal uses the built standalone
apphost. The SDK's real timers run on a manual clock that advances only after
the expected timer is armed and the scripted diagnostic streams are drained.
Use local string IDs and descriptive coverage keys for this suite.

| Contract | Wire scenario | Existing tests retained for additional detail |
|---|---|---|
| Missing session parameters and stripped binding | `sessions-001` | Session admission, escaped duplicate binding keys and no handler invocation on rejection |
| Duplicate in-flight ID | `framing-001` | Exact numeric spelling, retained budget precedence and number/string distinction |
| Hard commit wins over cancellation | `messaging-001` | Cancellation at admission, dispatch and post-response work |
| Notification before an unrelated reply | `events-001` | Dispatcher ordering on the response that actually scheduled the notification |
| Recover after an NDJSON parse error and tolerate lone surrogates | `framing-002` | Framing vectors and codec tests |
| Experimental method/field and local authority rejected before effects | `handshake-002` | Field traversal, conditional feature admission and admission order |
| Features do not shrink, even after a later explicit opt-out | `handshake-001` | Handshake state and configuration tests |
| Constructor options error, with all problems | `options-002` | SDK option and launch configuration tests |
| Refused launch, early exit, readiness deadline with exact stdout/stderr tails, connect deadline | `launch-001` through `launch-004` | Clock boundary and child-exit arbitration |
| Protocol mismatch, unsupported and omitted versions | `handshake-003` and `handshake-004` | SDK lifecycle tests |
| Cancel signalling, typed error, and normal committed result | `messaging-002` | Both framings, correlation and cancellation races |
| SDK force-stop suppresses an in-flight write before rejecting outstanding calls | `lifecycle-001` | Callback cancellation and actual pipe failure behavior |

Use the stdio reader-ready checkpoint for the idle test; it emits a marker
on existing stderr rather than starting the test observer's socket. Disable
CLR diagnostics and test clock hooks for this launch. Keep stdin open but
empty until after checking the process; then send a ping to prove that the
observed child was usable, not just stuck before startup.

| OS | Idle observation |
|---|---|
| Linux | Inspect all `/proc` FD links and each task's child list. Watch the working directory, data directory and an unrelated subdirectory with inotify. Reject directory reads and queue overflow, but allow ordinary file reads. |
| macOS | Inspect open socket descriptors with `lsof` and parent PIDs with `ps`. |
| Windows | Inspect PID-owned TCP/UDP endpoints with `netstat` and query direct child processes through CIM. The endpoint table is not a raw handle census and does not expose unbound sockets. |

Linux inotify does not identify which process read a directory. Keep watched
fixtures outside the checkout, resolving symlinks before accepting a temporary
directory and falling back to an external system temporary directory if
needed. Also place the idle fixture behind a non-listable parent to reduce
incidental traversal by unprivileged processes. The wrapper receives the exact
paths, and the probe still rejects reads of all three watched directories.

On all three OSes, the compiled-code guard disallows directory enumeration
in the standalone wrapper, runtime core and base configuration namespace.
The environment guard prohibits raw startup environment reads. The
standalone resolver uses exact-name lookups through the knob registry,
including for injected environment sources. Explicit settings reads and
startup housekeeping are not scans.

## Alternatives Considered

- Use only SDK and architecture tests. They already exercise many boundary
  cases but are not runnable scenario inputs.
- Use only a scripted peer or only real child processes. A scripted peer
  cannot demonstrate runtime admission before side effects. Real children
  alone make commit, notification and timeout ordering expensive or racy.
- Trace every syscall on each OS. That would add platform-specific tracing
  privileges, tools and runtime overhead to regular CI.

## Consequences

- The missing-binding string is the catalog text inside the runtime's
  existing plain request-error wrapper. The .NET SDK exposes both mismatch
  forms as a startup exception; the scenario distinguishes them by exact text.
- The fixture commits an observable effect instead of relying on a real
  session-creation implementation. The surrogate replacement is the current
  .NET observation, not a requirement on how all SDKs represent lone surrogates.
  Stdio tests do not stand in for local sockets or a future network stack.
- The original wildcard options example is retired because that option is
  not implemented in the SDK yet. The replacement uses two currently
  supported validations.
- Socket and child inventories are point-in-time observations; they do not
  prove that transient activity did not occur. Linux directory monitoring is
  limited to the watched roots. Native or third-party scans outside those
  roots and equivalent passive directory-read tracing on macOS and Windows
  are not covered. The static guard also prevents direct managed directory
  enumeration in its named layers outside startup; future intentional scans
  should live in request-owned providers.
