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

Use a bounded, in-tree Myers search and render three context lines. Callers
convert actual separators to forward slashes using the source filesystem's
path flavor. The renderer quotes and escapes literal backslashes; it does
not reinterpret them as separators. Creation retains the product's
`create file mode` and `--- a/dev/null` convention, while deletion uses
`deleted file mode` and `+++ /dev/null`. The patch uses LF for its own
syntax and preserves supplied line content.

Limit each input and the rendered patch to 5 MiB of UTF-8. Independently,
allow up to 256 Ki line offsets per side, one million combined diagonal
visits and line equality checks, and 32 Mi UTF-16 code units budgeted for
equality comparisons. Reserve diagonal work before allocating each trace
row. The search stops at its budget rather than depending on elapsed time
or the rendered size. Report `Size` for the byte cap and `Work` for a
token or search cap; neither returns a patch or partial counts.

DiffPlex was initially selected and verified for trimming and NativeAOT,
but its search does not expose a work budget. Running it with only a byte
cap or abandoning a timed-out background task would leave the expensive
search running. The replacement uses only the .NET base libraries and was
verified with a warning-free Linux x64 NativeAOT publish and round-trip run.

## Consequences

These are preview patches, not a byte-for-byte emulation of Git's headers
or its hunk tie-breaking. No Git installation or worktree is required.

The existing benchmark jobs capture diff latency, managed allocation and
fresh-process first diff. Pull requests report only; pinned nightlies apply
the percentile tolerances once a matching snapshot is reviewed and checked
in. The pinned runner provisioning is tracked by [#214](https://github.com/intergalactive/galaxy/issues/214).
