# ADR-0097: Session directory terminology and loopback-only plain TCP

- **Status:** Accepted
- **Date:** 2026-12-22

## Session directory

A **session directory** holds one session's persisted metadata and files. A
**workspace** groups working folders and is not the location of that state.
The working root, LSP workspace APIs, and repository-scoped MCP and hook
configuration are separate concepts.

Use `session.yaml` and `.session-fork.lock` for the record and fork lock.
Use `session.directory.*` with `get` for directory RPCs, and
`session.directory_file_changed` for file notifications. Session management uses
`createDirectory`, `loadRecord`, and `updateRecordFields`; session results use
`sessionDirectory`. These names reserve the new vocabulary for the corresponding
surfaces as they are implemented. The creation mutex is `SessionDirectoryLock`
with its existing rank and timeout, and the internal Session FS effect is
`session_directory_diff`.

The [compatibility gate](0011-schema-compat-and-golden-gates.md) still compares
to the existing baseline. The former RPC namespace and result field appeared
only in lint policy, not in the checked-in schemas. No live RPC or persisted
schema changed, and no waiver or baseline reset is needed.

## Standalone plain TCP

Normalize IPv4-mapped addresses to IPv4, then reject any non-loopback address
with S01-015 before creating a socket or writing readiness to stdout. This
supersedes the non-loopback allowance in
[ADR-0061](0061-standalone-tcp-listener.md). A token authenticates a connection
but does not encrypt it. Loopback token admission is unchanged; use a TLS
WebSocket listener for remote access.
