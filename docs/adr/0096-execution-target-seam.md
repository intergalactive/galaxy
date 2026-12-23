# ADR-0096: Execution target seam

- **Status:** Accepted
- **Date:** 2026-12-22

## Context

Tools and runtime-owned work both need processes and files, but they must
not silently share a placement policy. Future targets and containment
policies need a single integration point that does not change callers.

## Decision

- Register execution leaves by kind in the existing seam catalog. The only
  product leaf is `local`. A descriptor defaults to `{kind: "local"}`; it
  can also represent `{kind: "container", engine, container, user?, workdir,
  env?}`. This does not add a session setting or a container implementation.
  Binding an unregistered workspace kind returns invalid params (`-32602`).
- Callers explicitly bind either workspace or host placement:

  | Placement | Target | Examples |
  | --- | --- | --- |
  | Workspace | Session target (default local) | Shell, file tools and rewind, search, git, language servers, verifiers, workspace-defined processes, workspace spills |
  | Host | Always local | Runtime-owned commands such as `apiKeyCommand`, plan file, hooks and stdio MCP servers from managed policy, the session, its config sources, the user, and plugins |

- Spawn takes argv (no implicit shell), cwd, and an owned environment
  snapshot with no inherited child variables. The launcher passes that
  snapshot to the OS; the OS or executable can add its own startup
  entries (for example, Windows ARM64 can add `PROCESSOR_ARCHITECTURE`).
  For the local target, the executable and cwd must be absolute. The piped
  launcher uses the [existing process-group and Job Object primitive](0040-launch-time-process-containment.md).
  A supervised child has independent input, output, error, root-exit and
  whole-tree cleanup operations. Terminal and detached launch have distinct
  launcher hooks; when no launcher is installed, reject rather than
  silently substitute a pipe or escape server ownership. Production PTY
  integration is tracked in [#334](https://github.com/intergalactive/galaxy/issues/334).
- Reserve a child before awaiting the launch. Before draining sessions,
  server shutdown stops admitting launches, cancels pending starts, and
  joins cleanup of all owned children. Host finalization joins the same cleanup
  if a server shutdown did not finish. A failed launch whose tree cleanup
  is unconfirmed retains its reservation. Shutdown retries confirmation
  when it still has a supervisor handle and fails if cleanup remains
  unconfirmed. Exit observations have their own deadline, and disposal
  cancels them before acquiring the lifecycle gate. An embedded host without a trusted
  supervisor invocation does not re-enter an arbitrary executable
  ([#335](https://github.com/intergalactive/galaxy/issues/335)).
- The target owns path interpretation and link queries. File operations
  expose streams and metadata, not on-host paths for callers to open.
  The local target resolves parent navigation through links before passing
  paths to managed I/O, without dereferencing a final link on rename or delete.
  Directory moves require an absent destination. Unix no-replace moves are
  atomic and fail if the filesystem does not support them. Unix workspace
  streams open without waiting for a peer and must refer to a regular file
  before a read or truncation can occur. Overwriting through a symbolic link
  still creates a missing referent. Paths containing NUL are rejected before
  filesystem access.
  The caller must pass its write gate before mutation. The probe returns
  an opaque fingerprint; it is not authorization or an atomic-write
  precondition. Container workspace spills and their cleanup must use
  target operations, not a local fallback.
- An IL architecture test rejects direct process and filesystem access
  from runtime assemblies, including delegates, and pins the exceptions
  to their existing adapters. Private persistence, including the
  [session directory](0097-session-directory-and-loopback-tcp.md), and
  logs are not workspace accesses. Standalone `-C`, host settings bootstrap, and Linux
  containment's fixed `/proc` reads are explicit, narrow exceptions.
  Host trust bundle reads use the local file adapter during bootstrap.

## Alternatives considered

Routing by tool name would misplace tools that serve multiple roles.
Letting callers use BCL processes or open a returned host path would
bypass target selection and shutdown ownership. Neither is supported.

## Consequences

Tests can register a recording target without touching host paths. This
seam is not a security sandbox. It does not implement container execution,
a detached supervisor, sandbox wrapping, or workspace tools.
