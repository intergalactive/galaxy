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
  directory, or `PATH`. Standalone launches continue to re-execute themselves.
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
  The runtime never starts the requested command outside the supervisor.
- Each server retains ownership of its contained trees until release or
  shutdown. The supervisor starts each command with exactly the command's
  explicit environment, not the embedding's or the helper's environment.

## Consequences

Embedding packages must ship the matching helper or configure an explicit
replacement. The probe checks compatibility, not authenticity; give the
runtime only helper paths you trust.
