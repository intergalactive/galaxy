# ADR-0120: Host-owned provider credential commands

- **Status:** Accepted
- **Date:** 2026-12-24

## Context

A provider can obtain a fresh key for each request. Acquisition belongs on the
runtime host, not the session's workspace target, and must finish before the
request is sent.

## Decision

- A static bearer token suppresses the command. A configured command takes
  precedence over a static API key and never falls back to it. Replay does
  not run the command. An offline refusal is checked before starting a
  helper; network dispatch still checks redirects.
- Pending resolution of [the command contract](https://github.com/intergalactive/galaxy/issues/416),
  `apiKeyCommand` is one fully qualified executable path, not shell text or
  a path plus arguments. It runs via the supervised host target, in the
  executable's directory, with an empty environment and closed stdin.
- The command gets 30 seconds. Only exit zero with a nonempty printable
  ASCII token of at most 8,192 bytes on stdout is accepted. An optional
  final LF or CRLF is removed. Excess stdout cancels pipe and exit
  observation and triggers process-tree cleanup without draining stdout.
  Stderr is discarded. Failures
  are terminal and carry a fixed diagnostic; caller cancellation remains
  cancellation.
- Register each successful value through the runtime secret redactor before
  publishing its request header and non-secret generation. The latest 16
  distinct command keys per provider instance remain registered until
  disposal, with separate leases while requests are in flight. These keys are not saved
  to the secret store or passed to children.
