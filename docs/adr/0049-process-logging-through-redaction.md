# ADR-0049: Process logging through redaction

- **Status:** Accepted
- **Date:** 2026-12-19

## Decision

- `ProcessScope` owns the level ceiling, one subscriber, its sink registrations,
  the drop counter, and the redaction filter. Offer sanitized records once to
  bounded sinks; never run sink I/O on the producer. Count rejected offers,
  reentrant writes, and failed deliveries without emitting another log.
- Use only event fields for attribution. Records with no `session_id` stay in
  the process log even if the current activity has a session tag. Structured
  host delivery requires an opted-in in-process engine and a live session in
  the current host-event isolation scope. It writes to the bounded host log
  reader, never to the connection's protocol writer or the session event stream.
  Contention on routing or session lookup drops the record without waiting.
  Session lookup and mailbox offer share one critical section. The typed
  record is in-process only; the stable wire payload stays opaque.
  The earlier raw host-event injection path cannot publish kind `log`.
- Redact messages, identifiers, field names and values before structured log
  delivery. Replace URL user info as a whole; do not retain the user name.
  Normalize known proxy fields to `http://` when scheme-less, including within
  decoded JSON strings and arrays. In prose, a password separator or numeric port
  identifies a bare proxy authority; an email-like token alone does not.
  Mask through the last `@`, including
  any `=` rather than assuming it separates a label from the username.
  Scan named proxy assignments first, even inside URL queries; only the
  assignment's value is masked. `NO_PROXY` is not a proxy assignment.
  Honor matching quotes. Otherwise scan the whole token up to whitespace or
  a double quote, including apostrophes, semicolons, ampersands and commas.
  Scan each unhandled assignment value once for URL authorities, without
  looking for nested assignments in that fallback pass. Advance beyond a
  closing apostrophe only to mask userinfo in an authority that began inside
  the value. Sweep whitespace- and quote-delimited tokens for missed userinfo
  when a scheme delimiter, known proxy key or `@host:port` anywhere in the
  token indicates a proxy.
  Mask through the last `@`, even if an earlier match covered only part of the
  userinfo.
  Union registered-secret and proxy spans before rewriting the text. Recheck
  escaped process text and diagnostic slots before writing them. The diagnostic
  recheck only looks for registered spellings, since escaping changes token
  boundaries. Check complete file and stderr lines for registered spellings
  that span parts of the formatted record. If a diagnostic slot matches, mask
  it whole so it still decodes as a JSON string. Omit redacted session booleans
  from the structured envelope. If the serialized host payload contains a
  registered secret spelling, drop and count it rather than rewriting the JSON.
  Apply credential heuristics only before serialization. The redactor's existing
  boundary-aligned escape behavior
  ([intergalactive/galaxy#106](https://github.com/intergalactive/galaxy/issues/106))
  is unchanged.
- Runtime framing and host-event delivery failures are process log records.
  The generic framing library retains its type-only trace diagnostics for
  callers that do not supply a runtime subscriber. The wrapper uses reviewed
  Core operations on its explicit process owner; it receives no friend access.
  Standalone cleanup drains the stderr and file sinks it opened, including
  when file logging is disabled.
- File logging owns a background writer, startup retention pass and heartbeat.
  Use the directory lock for append, rotation, heartbeat and pruning. Inherit
  only an exact, rooted, canonical active path directly in the chosen directory.
  Reject link/reparse entries and non-regular files; rotate by renaming, not
  truncating. The selected log directory is launcher-controlled.
- Prefer the explicit level over a supplied `logLevel` setting, then `info`.
  The debug knobs set the file ceiling to `debug` only and never override
  `none`. The standalone wrapper retains the narrower `--log-level` spellings
  documented by `S01-074`; the shared resolver also accepts `default`.
  Allow a daemon launcher to request files through the logging seam; do not
  accept `--daemon` yet, because this slice does not implement daemon transport.

## Boundary choices

- Resolving the default directory does not create it or the data directory.
  File-writer setup creates the log directory only when enabled. User-settings
  loading, embedded startup ownership and the serving wrapper are separate
  work; the current wrapper configures logging after validation and closes its
  file worker when it returns. There is no session-event bridge or C ABI sink.
- Both debug and trace use the `DEBUG` file category; the structured record
  distinguishes them. Severity ranking is independent of the public
  `RuntimeLogLevel` numeric values. A sidecar follows its active owner's
  protection; an archive is never protected. “Newest” uses mtime, with ordinal
  path ordering to break ties. Retention and heartbeat are best-effort.
- Allow up to 200 ms of retry delays while acquiring the directory lock at
  startup or before a background append. On Unix, explicitly unlock before
  closing: a concurrent process launch can briefly retain a copy of the
  descriptor. Once acquired, rotation and append run only once, even after
  partial failure. Reserve truncation marker space before accepting a
  complete record. A truncated batch ends at a UTF-8 scalar boundary.
- The spec requires nonblocking, counted drops but does not choose host queue
  sizes. Reject records conservatively estimated above 64 KiB before
  serialization, check the actual serialized size, and cap queued payload and
  scope bytes at 1 MiB and queued records at 256. Reading a record releases its
  byte charge; closing the writer leaves already queued records readable.

## Update (2026-12-29)

Retention prunes only the directory it verified
([intergalactive/galaxy#146](https://github.com/intergalactive/galaxy/issues/146)).
It opens the log directory once without following a final link or reparse
point, takes the directory lock relative to that handle, and then lists,
inspects and deletes entries relative to the same handle. It never reopens the
directory by name. If the path no longer opens as a directory that is not a
link, the pass is skipped. If the pinned directory is renamed and its path
replaced after it opens, the pass finishes in the pinned directory and leaves
the replacement untouched. Entries are inspected without following links, and
only regular files are deleted. On Windows, the pinned handle also prevents
renaming the directory during the pass.

## Update (2026-12-29): Query-parameter proxy assignments

An unquoted named proxy assignment inside a URL query is still masked through
the last `@` in its unquoted run
([intergalactive/galaxy#133](https://github.com/intergalactive/galaxy/issues/133)).
A partly shown password is worse than an over-masked neighboring parameter.

RFC 3986 userinfo may contain `&` and `=`, and passwords in logs often
contain an unencoded `@`. Any `@` after a literal `&` could therefore end the
userinfo, so the `&` cannot end the proxy value. For example,
`https_proxy=http://u:p@ss&w=x@host` and
`https_proxy=http://user:pw@proxy.example&q=keep@example.org` both mask
through the final `@`, and the second hides `q=keep`. When no `@` follows
the `&`, the mask already ends before it, and later parameters stay visible,
as in `https_proxy=http://user:pw@proxy.example&q=keep`. Bounding the value at
the `&` would change no output in that case, so the scanner has no query
bound.
