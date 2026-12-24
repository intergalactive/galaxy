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
  opt into query-path conversion with `windowsSeparators`. Ignore-file scope
  keys must already be normalized; use `GlobPath.Normalize` with
  `windowsSeparators: true` for Windows scope spellings. Pattern backslashes
  still escape the next character.
- Both dialects compile to the same forward-transition matcher without recursive
  backtracking. Compilation computes a minimum width, and matching visits only
  reachable states. A branching match may visit at most one million states per
  path or basename attempt. No matching budget error is specified. The
  boolean APIs throw `GlobMatchBudgetExceededException` when they cannot
  decide, so negation, ancestor checks, and lower-priority rules cannot hide
  exhaustion. A definite basename match can still settle a glob whose full
  path attempt ran out of work. Patterns that remain malformed after parsing
  fallbacks never match, even when negated. Compilation reports one warning per
  such pattern via a caller-provided sink or `Trace.TraceWarning`; matching
  never warns.
- `GitIgnoreMatcher` consumes `info/exclude` and `.gitignore` contents as a
  snapshot. It applies the last matching line from the highest-precedence
  applicable file: the deepest `.gitignore` first and `info/exclude` last.
  An excluded ancestor stops the walk before rules beneath it can take effect.
  Git syntax, byte-oriented wildcards, anchoring and directory-only rules are
  separate from generic glob syntax. Callers may pass Git's `core.ignoreCase`
  setting. With that setting enabled, Git tests folded candidate bytes against
  literal bytes in escapes and bracket sets. For example, `\A` and `[A]`
  match neither `a` nor `A`, but `[!A]` matches both.
- In the generic grammar ([#354](https://github.com/intergalactive/galaxy/issues/354)),
  one star never crosses a separator, but runs of two or more can, even within
  a segment. A segment-leading `**/` may match zero directories. Both the
  preceding segment boundary and the following slash follow parsed tokens
  through brace branches, without expanding alternatives; for example,
  `{**,src}/foo` matches `foo`. A brace group needs a top-level comma to
  alternate (empty alternatives are allowed); otherwise its braces are
  literal. An escaped comma is literal. A single `./` can appear on either
  side of the leading `!` run and is stripped. An odd count of `!` negates.

## Alternatives considered

Using Git as the runtime matcher would require subprocesses and a repository
for every consumer. Translating both languages to unrestricted backtracking
regular expressions could make repeated matching expensive on hostile inputs.
Instead, the test suite uses Git as an oracle in one batched comparison per
`core.ignoreCase` setting, with user-level excludes disabled.

## Consequences

Callers supply canonical repository-relative paths, directory metadata where
needed, and ignore-file contents. An explicit trailing slash is significant
to Git pathname rules: `dir/**` can match `dir/` without matching `dir`.
The matcher does not discover files, read Git configuration or the index,
or apply global excludes. Callers rebuild the snapshot when ignore inputs
change.
