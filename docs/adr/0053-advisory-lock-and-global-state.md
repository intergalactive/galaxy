# ADR-0053: Advisory file locks and GlobalState

- **Status:** Accepted
- **Date:** 2026-12-19

## Context

P02.22 and configuration spec §§3.1–3.3, 3.8 and 8 require safe configuration
read-modify-write without changing the launch roots or bringing settings
layering forward. Publication uses the existing [atomic writer](0032-shared-atomic-file-writer.md).

## Decision

- The process-wide, reference-counted lock registry uses the resolved target
  pathname, including resolved parent symlinks. Unix compares ordinally;
  Windows uses a canonical volume/parent path and case-insensitive comparison.
  The key is a pathname, not an inode: atomic replacement changes the inode,
  and replacing one hard link does not replace the others. A waiter has a
  five-second budget, driven by the runtime clock.
- Settings writers also hold an exclusive lease on the resolved target's
  `.lock` sidecar from before the fresh read until after publication. An empty
  regular file is sufficient: Unix holds `flock(LOCK_EX | LOCK_NB)` on the
  open file; Windows opens it without sharing. The runtime leaves the sidecar
  in place so waiters cannot lock separate files across an unlink. OS handle
  lifetime releases the lease, including on process exit; there is no PID,
  timestamp, expiry, or stale-file deletion. Unsupported paths fail
  immediately. Actual contention retries at 50 ms intervals for up to five
  seconds, independently of the in-process budget.
- Transactions parse JSONC, preserve unknown keys, and publish plain
  two-space JSON with a final LF. A multi-key edit publishes one object;
  separate successful edits are never rolled back. Whole-file replacement
  requires the exact snapshot for the same file. Per-key guards compare
  presence/value and a process-local mutation revision; even same-value local
  writes change the revision. An observed external byte change invalidates all
  guards on that file. No revision metadata is written.
- GlobalState lives at `<data-dir>/config.json`. It normalizes known keys,
  keeps unrecognized keys, and drops invalid known keys from the returned
  view. An ambiguous spelling collision is reported as invalid rather than
  selecting a winner. Malformed files read as an empty view; writes never
  publish a salvaged or malformed object, even to repair it. The user can fix
  the file in an editor. The in-process cache is keyed by resolved path and
  reuses immutable parsed snapshots for unchanged bytes. Loading, disk
  writes and cache refresh use the same per-file lock. No file is loaded or
  created at embedded host startup.
- The read-only config section routes each key to one explicitly declared
  owner, without fall-through on absence or JSON null. It can carry the
  selected secret-store capability without exposing any credentials itself.
  User-scope mutation targets the first named config source; no data-dir
  fallback is allowed.

## Spec gaps and conservative choices

- Configuration spec §3.8 does not define a lease encoding or stale-owner
  policy. A kernel-held lease avoids clock skew, PID reuse and racing an
  active writer to remove an apparently stale file. Cooperating processes
  must not unlink or replace a sidecar.
- Configuration spec §§3.8 and 8 do not define durable per-key revisions or
  ask for a cross-process lease for GlobalState. A GlobalState read rechecks
  disk for external changes, but simultaneous writes in different processes
  are not serialized for that file. Byte-identical changes by an external
  writer between reads cannot be distinguished without extra state.
- Configuration spec §§3.3 and 3.4.2 do not define the winner when multiple
  members map to the same known key. Neither wins; mutation is refused.
  Configuration spec §3.3 does not prescribe nested plugin record validation:
  the store validates the documented containers and common fields, not the
  plugin-specific coupling or schema (Plugins spec §§6.2 and 6.4).
- Configuration spec §3.2 describes socket ownership and temporary-directory
  fallback. This change names the layout only; socket realization belongs
  with the listener and is not part of configuration persistence.

## Alternatives considered

PID/timestamp sidecars need a stale-break protocol and can create overlapping
owners. File identity is not stable across atomic rename. Persisting revision
markers would change the file format and require interoperability with user
editors. A cache without fresh read-before-mutate could erase unseen changes.

## Consequences

The sidecars have no content to recover and survive normal shutdown. The
transactions remain advisory; concurrent editors or processes that bypass
the lease are not serialized. Settings schema and layering, secret backends,
plugin behavior and model-selection ownership markers are not implemented here.
