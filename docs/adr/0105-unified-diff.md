# ADR-0105: Unified diff

- **Status:** Accepted
- **Date:** 2026-12-23

## Context

Edit previews, rewind, and `/diff` need one text-diff implementation and one
definition of changed-line counts.

## Decision

Treat LF as the sole line separator. Retain the LF in the comparison token
and preserve any preceding CR as content, so CRLF and LF lines compare
differently. A bare CR does not split a line. Do not normalize based on Git
attributes: the service compares the text it receives, independent of a
worktree or Git configuration.

A nonempty unterminated tail is one line. After displaying that line, write
LF and `\ No newline at end of file` on its own line. The marker is not a
line in either hunk range or in the added/removed counts. An added or removed
unterminated line counts once; adding or removing only its final LF counts
as one deletion and one addition. An empty file has zero lines.

Verified with `git diff --no-index` and `git diff --no-index --numstat` on
raw inputs without attributes: converting two CRLF lines to LF reports
2 added and 2 removed; changing a bare-CR tail or adding its missing final
LF reports 1 added and 1 removed; creating or deleting an unterminated
single-line file reports exactly one changed line on the appropriate side.

Use DiffPlex Myers blocks with an LF-preserving chunker and render three
context lines. Use forward slashes and synthetic headers; creation retains
the product's `create file mode` and `--- a/dev/null` convention, while
deletion uses `deleted file mode` and `+++ /dev/null`. The generated text
uses LF for its own syntax and preserves supplied line content.

[DiffPlex 1.9.0](https://www.nuget.org/packages/DiffPlex/1.9.0) is Apache-2.0
and has no transitive dependencies. The custom chunker API uses static .NET
calls without reflection or code generation. A .NET 11 Linux x64 NativeAOT
publish with trim/AOT warnings treated as errors ran that API successfully.

Limit each input and the rendered patch to 5 MiB of UTF-8. An exceeded
limit returns no patch or counts rather than reporting a partial change.

## Consequences

These are preview patches, not a byte-for-byte emulation of Git's headers
or its hunk tie-breaking. No Git installation or worktree is required.

The existing benchmark jobs capture diff latency, managed allocation and
fresh-process first diff. Pull requests report only; pinned nightlies apply
the percentile tolerances once a matching snapshot is reviewed and checked
in. The pinned runner provisioning is tracked by [#214](https://github.com/intergalactive/galaxy/issues/214).
