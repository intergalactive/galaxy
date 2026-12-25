# ADR-0124: Isolate containment probe ownership

- **Status:** Accepted
- **Date:** 2026-12-24

## Context

The embedded helper's version probe was a direct child of the host. A host
reaper could release its PID between the group check and a signal, and
descendants could leave the group. On Windows, restricting which handles the
probe inherited did not stop concurrent host launches from inheriting the
probe's temporary pipe ends.

## Decision

- Start the runtime package's adjacent executable in a one-shot owner mode.
  An override selects the probe image, not its owner. Without the packaged
  owner, startup fails closed. The embedder sends the image identity and
  explicit environment over a current-user-only pipe; the owner checks the
  image and constructs the fixed version arguments itself. The embedder
  never waits on or signals a probe PID.
- The Unix owner resets the inherited `SIGCHLD` disposition so the embedding
  app cannot accidentally enable automatic reaping inside it. It creates a
  separate session before connecting to the host, so a signal to the host's
  process group does not end cleanup.
- On Linux the owner is a subreaper in the verified procfs PID namespace.
  It uses the existing per-process identity checks and pidfds where available.
  The owner preserves native procfs errors: only `ENOENT` and `ESRCH` count
  as disappearance, not `ENOTDIR` or other read failures. This does not
  replace the child-reaping check.
  Escaped descendants are adopted and reaped. The owner does not acknowledge
  cleanup until `waitpid` confirms there are no children. It does not signal
  a numeric process group.
- On macOS, public process notifications cannot track all descendants before
  they reparent. Run the version command through `/usr/bin/sandbox-exec` with
  a no-fork profile and wait for its one direct child. The owner can signal
  that child by PID while it is still the sole reaper; no group signal or
  membership snapshot is needed. If the policy cannot be installed, do not
  run the version command without it. This policy does not apply to drivers.
- On Windows the owner starts without inherited handles. It creates any
  inheritable probe pipe ends in its own handle table, selects only the
  three standard streams, and assigns the probe to a non-breakaway job at
  creation. The owner closes the pipe ends and confirms job drain before
  replying.
- The caller's handshake and reply wait have a hard deadline. The owner has
  its own probe deadline; a caller that times out or disconnects does not
  cancel cleanup. Only bounded version output is read, and only after the
  root exits. The explicit driver environment is unchanged.
- Both Unix launches check the UTF-8 byte length of every socket address,
  including the supervisor's stream suffixes. If the preferred temporary
  directory does not fit, the host uses a short, atomically created
  owner-only directory. It restores owner permissions without changing the
  host's umask, and unlinks the sockets and directory as soon as all required
  connections are established. Failed startup still cleans up on disposal.

## Consequences

The package executable is required even with a custom helper. Version helpers
on macOS must not need subprocesses. The macOS version probe depends on the
system-provided policy launcher; failure to apply the policy prevents embedded
startup on that system. On Unix, a process the kernel cannot yet terminate
may delay owner exit, but cannot delay the caller beyond its deadline or
produce a successful probe reply before cleanup.

This decision replaces the probe ownership portion of
[ADR-0116](0116-embedded-process-containment-helper.md). The helper identity
and package trust limits in that ADR remain unchanged.
