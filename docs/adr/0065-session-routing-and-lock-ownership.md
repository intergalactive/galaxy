# ADR-0065: Session Routing and Lock Ownership

- **Status:** Accepted
- **Date:** 2026-12-20

## Context

Session requests must resolve to the correct in-process session even when the
same public ID is reused. Lifecycle operations must serialize without blocking
answers needed to settle already-admitted work.

## Decision

- Public and native IDs are ordinal, case-sensitive ASCII path segments. Create
  allocates a lowercase UUIDv4 for an absent, null, or empty ID; lookup never
  normalizes or generates an ID. A new root must match its public and native
  IDs. An explicitly aliased registration keeps both IDs. General requests
  validate the ID immediately after checking its presence and type, before any
  lookup. Malformed strings use invalid params with a bounded JSON literal;
  valid inactive IDs take the unknown-session path.
- The engine owns both directions of the routing registry. Its existing
  transaction gate coordinates route mutation with attachment changes; the map
  uses the recursive-read lock from [ADR-0015](0015-concurrency-patterns-p6-to-p10.md).
  Map guards are synchronous and never span a host callback or an await.
  Each insertion takes the next process-wide, non-wrapping registry generation.
  This is the only generation. Reattaching to a live route or updating its
  descriptor keeps its generation. Async work carries the public ID and
  generation and does nothing if the key no longer matches. Disposal reserves both
  IDs until teardown and registration admissions finish. A canceled open that
  has not published releases both IDs immediately.
- Lifecycle locks are pinned by route registrations and by active or waiting
  operations. Create can alias its request reservation to the final ID before
  publishing the route. An occupied alias cannot be redirected to a different
  lock. An authorized nested resume receives the parent operation explicitly;
  the parent drains all counted nested resumes before releasing its guards.
- Resume holds the dispatch barrier exclusively. Ordinary requests hold it
  shared, after taking the lifecycle lock when required. Settlement methods
  and forward event-log long polls bypass the barrier. A request rechecks
  liveness and ownership after acquiring its guards. Both dispatch paths lease
  the current route generation along with request admission; wire dispatch
  holds both through response publication and any post-response work.
  The session state lock and managed
  settings mutex are separate; an event publisher must drop the state write
  guard before publishing.
- Active references and retention prevent ordinary retirement. A refused
  retirement leaves admissions open and returns a release notification so the
  caller can retry within its teardown deadline. Explicit scope disposal may
  override retention but does not remove a route with admissions outstanding.
  Only attachments eligible to keep a session alive hold connection references;
  collected connections release theirs when the weak index is pruned. On
  disconnect, orphan retirement takes the lifecycle and close locks outside
  the engine transaction and rechecks the route, references, and admissions
  within the connection cleanup budget. After committing retirement, it
  releases both locks; the session owns teardown and keeps the route reserved.

## Alternatives Considered

Removing a route before teardown would make stale continuations ambiguous.
Using independent locks for request and public IDs would allow lifecycle work
to overlap at publication. Making every request wait on the dispatch barrier
could prevent the very callback or tool response that a resume is waiting for.

## Consequences

The registry key is available to the event core and cleanup consumers, and the
session state lock supplies the bounded write path. Lifecycle RPC handlers can
use the ID helpers and lifecycle operation API as they are registered. A cold
resume inserts a new route and takes a fresh generation; a warm resume keeps
the current one.

## Update (2026-12-24): stale and overdue orphan retirement

For [#257](https://github.com/intergalactive/galaxy/issues/257), connection cleanup
captures an orphan claim under the engine transaction gate when it releases the
last owning reference. This can happen when a framed connection enters `Closing`,
before registration cleanup. Cleanup cannot claim again for a reference that has
already been released, but may claim when weak-index pruning released the last
peer in the meantime. That evidence survives earlier pruning by other callers
and clears when a new eligible owner attaches. An intentional supervised
disconnect accounts for dead peers before releasing its own reference. A new eligible
owner, including one made eligible by authentication, invalidates the claim and
cancels its waits. The claim identifies the ownership revision, not a second
registry generation. Retirement checks the claim, route generation, and current
references before closing. This preserves supervised retention even if the
supervisor has already disconnected.

If a lock or admission remains busy at the connection cleanup deadline, the
connection stops joining retirement. The session's task scope starts at most one
retry for the claim, waiting for progress without a new deadline or polling.
Session shutdown or a new owner cancels the retry, including pending lifecycle
acquisition and admission waits.
