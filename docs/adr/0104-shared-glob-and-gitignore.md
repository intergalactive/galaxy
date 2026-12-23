# ADR-0104: Shared glob and Git ignore matching

- **Status:** Accepted
- **Date:** 2026-12-23

## Context

Path filters need reusable matching without filesystem access or subprocesses.
Repository ignore rules use a different pattern language and evaluate rules
relative to the directory that declares them.

## Decision

- `GlobPattern.Compile` produces a reusable, case-sensitive predicate for
  repository-relative paths. `IsMatch` tests the full path and basename before
  applying leading `!` parity. Canonical paths and ignore-file scope keys
  retain literal backslashes. Callers handling Windows spellings explicitly
  opt into separator conversion with `windowsSeparators`, or normalize a
  scope key with `GlobPath.Normalize` before passing it. Pattern backslashes
  still escape the next character.
- Both dialects compile to the same forward-transition matcher without recursive
  backtracking. Compilation computes a minimum width, and matching visits only
  reachable states. A branching match may visit at most one million states per
  path or basename attempt. An exhausted attempt is undecided, not an ordinary
  non-match: negation cannot turn it into a match, and Git ignore leaves the
  path visible rather than falling through to a lower-priority rule. Malformed
  patterns never match, even when negated. Compilation reports a warning once
  per malformed pattern via a caller-provided sink or `Trace.TraceWarning`;
  matching never warns.
- `GitIgnoreMatcher` consumes `info/exclude` and `.gitignore` contents as a
  snapshot. It applies the last matching line from the highest-precedence
  applicable file: the deepest `.gitignore` first and `info/exclude` last.
  An excluded ancestor stops the walk before rules beneath it can take effect.
  Git syntax, byte-oriented wildcards, anchoring and directory-only rules are
  separate from generic glob syntax. Callers may pass Git's `core.ignoreCase`
  setting.
- The generic grammar does not fully specify recursive-star placement, singleton
  brace groups, or the order of the negation and `./` prefixes
  ([#354](https://github.com/intergalactive/galaxy/issues/354)). Until clarified,
  two or more stars can cross separators; a segment-leading `**/` may match zero
  directories. Segment boundaries follow parsed tokens on each brace branch;
  an escaped comma is literal. Brace groups require a comma, and a single `./`
  can appear on either side of the leading `!` run.

## Alternatives considered

Using Git as the runtime matcher would require subprocesses and a repository
for every consumer. Translating both languages to unrestricted backtracking
regular expressions could make repeated matching expensive on hostile inputs.
Instead, the test suite uses Git as an oracle in a single batched comparison
with user-level excludes disabled.

## Consequences

Callers supply canonical repository-relative paths, directory metadata where
needed, and ignore-file contents. An explicit trailing slash is significant
to Git pathname rules: `dir/**` can match `dir/` without matching `dir`.
The matcher does not discover files, read Git configuration or the index,
or apply global excludes. Callers rebuild the snapshot when ignore inputs
change.
