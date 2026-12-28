# ADR-0176: Active-session listing, activity and log notices

- **Status:** Accepted
- **Date:** 2026-12-27

## Decision

- Serve the lifecycle queries from live registry generations. List and
  metadata read the live listing projection. Filter fields match exactly and
  are combined with AND. `cwd` is the current session directory; repository
  fields describe its primary workspace member, not another member or the
  workspace manifest's directory. If resolution supplied no repository
  facts, omit them instead of guessing or running git from an RPC.
- `getLastId` considers only non-detached sessions with a named or
  non-housekeeping durable history. Use the last durable event's timestamp as
  the live stand-in for journal modification time and break equal times by
  ordinal session ID. A missing metadata entry has no `session` member; a
  missing history request returns `Session not found: <id>` (`-32603`).
  History reuses the public externalizer; it is not a raw journal dump.
- For a live snapshot, read the event tail and queue state under the session
  state read lock. Use the canonical start when there is no live event, and
  the latest live event's own timestamp otherwise, including ephemeral
  events. Parked work is processing but has no current activity.
- Cache the summary from the first durable root user message after
  redaction; a supplied record summary takes precedence. Until session
  records supply a last-client value, report the creating client. Attaching
  an observer does not change that value.
- Time model calls and retry delays at their actual waits. Root tool start
  and completion determine tool activity; a pending root client answer takes
  precedence. Stamp visible transitions with the injected runtime clock.
- Foreground is one connection-owned designation in the runtime, separate
  from session attachment and session ownership. An opted-in caller can
  replace it; closing a different connection does not clear it. Refuse an
  inactive target rather than create a dangling designation.
- Send structured session notices after secret redaction and independently
  of raw log sinks. Route through a bounded best-effort queue to the
  originally resolved session generation. `sessionPersist` applies to all
  three levels, including errors. Use the extensible `log` category because
  the protocol does not specify one. An omitted curated message is empty;
  do not forward the raw process-log message in its place.

## Later

Disk-backed listing and journal modification times belong to P04.48.
Production sessions currently supply only `cwd`, so filters on `gitRoot`,
`repository`, or `branch` do not match. The working-directory refresh
(P03.111) will feed those fields into the listing projection for sessions
without resolved workspace metadata. P03.132 will supply workspace member
facts at create; listing uses the current primary member. Listing itself
does not probe git.
