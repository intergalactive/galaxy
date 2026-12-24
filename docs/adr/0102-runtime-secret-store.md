# ADR-0102: Runtime-owned secret store and cache

- **Status:** Accepted
- **Date:** 2026-12-22

## Context

The launcher selects where credentials live for the runtime's lifetime. The
SDK already maps its client `SecretStore` option to `--secret-store`. The
runtime needs a storage seam before provider and sign-in consumers adopt it.

## Decision

- Own a single store and cache per runtime engine. Address each item by its
  exact `(service, account)` pair. Default to `memory`, which does not open
  or probe any persistent backend. Unsupported store kinds fail startup
  with a catalog diagnostic instead of silently falling back to memory.
- Cache both values and misses. A bypass reads the selected backend and
  updates the cache on success, including on a miss. A per-item read sequence
  prevents an older read from overwriting a newer successful refresh.
- Register read and saved values with the process redactor before exposing them.
  Keep the 16 most recent distinct values per engine and exact item pair.
  Register a saved value again when committing it to the cache, since bypass
  reads may have rotated it out during the backend save. A backend failure
  leaves the cache unchanged and returns a fixed error without the backend's
  message or inner exception.
- Serialize writes and removals with a per-item mutex. Reads can run in
  parallel with backend mutations, but an odd generation marks a removal in
  progress and a changed generation discards an in-flight read. Publish
  change notifications after a commit without passing the secret value.
- Keep the network guarantees from [ADR-0089](0089-shared-provider-transport.md):
  request IDs are unique across registries in the process, and closing a
  connection cancels its own requests.

## Consequences

Secrets saved in memory do not survive a runtime restart. The wrapper validates
encrypted-store key-source syntax without opening a source while that backend
is unavailable. Persistent store backends, provider credential routing, and SDK
network callbacks remain deferred.
