# ADR-0116: Discover and verify the embedded process containment helper

- **Status:** Accepted
- **Date:** 2026-12-23

## Context

The standalone runtime re-executes itself to supervise local child process
trees. In an embedding, the process executable is the caller's application,
not the runtime. The supervisor owns process lifetimes; it is not an OS
sandbox.

## Decision

- By default, an embedded host uses `galaxy-runtime` (`galaxy-runtime.exe` on
  Windows) beside the loaded runtime library in `runtimes/<rid>/native/`.
  Use the library's location, not the current directory, the executable
  directory, or `PATH`. If the native loader only recorded a relative name,
  use the absolute path reported for the mapped image by the OS. On Linux,
  require a unique spelling matching the mapping's device and inode because
  process maps render a newline and a literal `\012` identically. If the
  path cannot be recovered, the default helper is unavailable. Standalone
  launches continue to re-execute themselves.
- The embedding can pass `--containment-helper <absolute path>` in its launch
  argument array. The .NET SDK exposes `ContainmentHelperPath` when building
  the argument array for an in-process host bridge.
- Before opening a server, invoke the helper directly, without a shell,
  using `--galaxy-containment-supervisor --version`. Require a successful,
  bounded probe that prints `--galaxy-containment-supervisor <version>` with
  the exact runtime version. A malformed or nonresponsive
  probe makes the file unusable as a helper. Report a relative override
  with S01-076, and a missing, non-executable, or mismatched helper with
  S01-077. An invalid override does not fall back to the packaged executable.
  Reject an alias of the embedding executable by file identity. Recheck the
  verified identity before each supervisor launch; on Linux execute through
  an open descriptor, and on Windows hold the executable open against
  replacement during direct PE image creation. The runtime never starts the
  requested command outside the supervisor.
- Run the probe in a dedicated Unix process group or Windows job. Close its
  standard streams and terminate that group or job even if the probe root has
  already exited. On Unix, recheck that the root is still waitable just before
  signaling; if the wait reports that the host reaped it, fail startup without
  signaling the numeric group. Signal only a group led by that child, never
  the caller's own group or group IDs 0 and 1. Read only the probe bytes
  already available, using the .NET Unix shim rather than calling variadic
  `ioctl` directly. On Windows only the three probe standard streams are
  inherited. Give both the probe and embedded supervisor a minimal explicit
  environment: the installed framework root when applicable, plus `SystemRoot`
  on Windows. The child may also observe startup variables not supplied by
  Galaxy: `__CF_USER_TEXT_ENCODING` from macOS CoreFoundation and
  `PROCESSOR_ARCHITECTURE` on Windows ARM64.
- Each server retains ownership of its contained trees until release or
  shutdown. The supervisor starts each command with exactly the command's
  explicit environment, not the embedding's or the helper's environment.

## Consequences

Embedding packages must ship the matching helper or configure an explicit
replacement. The probe checks compatibility, not authenticity; give the
runtime only helper paths you trust.

## Residual risk

Probe ownership and Windows handle isolation were revised in
[ADR-0124](0124-isolate-containment-probe-ownership.md).

Linux executes through an open descriptor. This prevents path substitution
but not writes to the same file between the final check and execution. macOS
reopens the path and compares its identity, then executes by path. The design
binds to file identity and fails closed on any detected replacement.

These checks do not protect against an attacker who can write to the runtime
package. That access permits in-place changes to the helper; write access to
the package directory also lets an attacker replace the runtime library itself.

- On Unix, `waitid(..., WNOWAIT)` confirms the root but does not reserve it.
  The embedding host can reap the root before `kill(-pid, SIGKILL)`, and the
  group ID can then be reused, so the signal could hit an unrelated group.
  Fully closing this window requires exclusive tree ownership, for example
  through a subreaper or pidfd-based ownership, tracked in
  [intergalactive/galaxy#403](https://github.com/intergalactive/galaxy/issues/403),
  which also tracks Windows handle isolation.
