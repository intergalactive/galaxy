# ADR-0218: `create` and `edit`

- **Status:** Accepted
- **Date:** 2026-12-30
- **Builds on:** [ADR-0186](0186-file-effect-driver.md) (file-effect driver),
  [ADR-0214](0214-rewind-capture-seam.md) (rewind capture seam) and the
  edit matcher.

## Context

The split-style `create` and `edit` tools share the file-effect driver,
unified diff, and edit matcher. The tools need these parts:

- the result texts S08-041 to S08-049 and S08-125 to S08-129, from the
  string catalog;
- description contracts for both tools;
- the `EDIT_BATCHING_EXAMPLES_ABLATION` instruction variant.

`edit` adds two forms: `replace_all` and an `edits` array of 1 to 50
entries. Each `edits` call must plan, prompt, diff, write and capture once.

## Decision

- **Tool logic.** `FileEditTools` in `Galaxy.Runtime` parses the
  arguments and plans each call through one
  `FileEffectDriver.WriteAsync`, so each call makes one plan, one `write`
  permission request with one diff, one write and one rewind capture. The
  arguments are parsed with `MaxDepth = Limits.MaxJsonNestingDepth`. A
  field of the wrong type counts as missing.
- **`create`.**
  - The intention is `Create file`.
  - The resolver verifies the parent is a directory on its resolved
    execution target. A missing or unsuitable parent gives S08-041.
  - The driver takes an optional `existing` callback. It stats the path
    under the path lock, before the read. An existing entry gives S08-042
    with `directory` for a directory and `file` for any other entry. A file
    that appears between the stat and the read gives the same `file`
    message.
  - The stat is awaited directly inside the driver's protected scope, so it
    has the same async-discipline suppressions as the other awaited
    operations. The changed `WriteAsync` signature refreshes the existing
    `WriteAsync` suppression keys.
  - `FileEffectPlan.SuccessFor` formats S08-043 from the written text, so
    `n` is the UTF-16 length after line-ending normalization.
- **`edit`.**
  - The intention is `Edit file`.
  - A single edit uses the existing matcher, with the per-call fuzzy ceiling
    and miss-feedback switch that the caller resolves. A miss reuses the
    text that `edit` already read, so it never adds a `read` prompt.
    `EDIT_RESULT_FEEDBACK` can also enable success feedback independently
    of the miss-feedback policy.
  - `replace_all` uses the new `EditMatcher.MatchAll`, an exact,
    left-to-right, non-overlapping pass. It reports a miss as "No match".
  - `edits` locates every entry in the pre-call text and rejects shared
    characters with S08-129. It merges the changes in offset order. An
    entry failure is `Edit <i>: `, then that entry's single-edit text,
    a newline and S08-128. The error keeps that entry's `error` value.
  - `old_str == new_str` gives S08-045 with no changes, so there is no
    prompt and no write.
  - The outcome reports `matchKind` (`exact` or `fuzzy`) and the highest
    fuzzy level, for `galaxy.edit.match_kind` and
    `galaxy.edit.match_level`.
- **Failure `error`.** `IFileEffectInvocation.Failure` gains an `error`
  argument, so "No match found", "Multiple matches found" and "Overlapping
  edits" can reach `ToolResult.Error`. A new `FileToolFailure` carries that
  value through the driver. The `core-exposed.txt` signature changes to
  match.
- **Descriptions.** `BuiltinToolPlan` holds the description, the
  instructions and the parameter texts for both tools. The `edit` schema
  requires only `path`, and `edits` has `minItems` 1 and `maxItems` 50.
  The JSON guard exceptions cover only parsing these fixed schemas, not
  parsing tool arguments.
- **Ablation.** `BuiltinToolFacts.EditBatchingAblation` (default `false`)
  swaps the `edit` instructions for one sentence with no examples. A live
  session sets it from the session's `EDIT_BATCHING_EXAMPLES_ABLATION`
  flag. The prompt-input fingerprint records the switch only when it is
  on, so existing fingerprints don't change.
- **Names.** The tool-name contract test is deferred to P03.115.

### Interim choices (spec gaps)

The open result and validation details are tracked in
[intergalactive/galaxy#791](https://github.com/intergalactive/galaxy/issues/791).
Until resolved:

1. `edit` on a missing file and a missing or non-string `path` or
   `file_text` use S08-174.
2. An `edits` value that is not an array, is empty, or has more than 50
   entries gives S08-048 before any read. A malformed entry uses the
   indexed entry-failure path.
3. If every `edits` entry is skipped (`old_str == new_str`), the result is
   S08-045. The `n` in S08-127 counts only the entries that were applied.
4. S08-129 names the first overlapping pair in entry order. Its line range
   is the shared character span. At a shared change offset, insertions run
   before replacements, ordered by the start of their matched span and
   then by entry index. Changes that consume text, such as a whole-line
   deletion's line break, are checked again after merging.
5. The multiple-match message is `Multiple matches found for old_str
   starting with "<first line>" at lines <ranges>. ` followed by S08-047.
   The closest-region suffix is `\n\nClosest region (lines a-b):` followed
   by `\n<n>. <line>` lines. Successful single-edit feedback appends the
   same unified diff that was approved for the write.
6. Result texts show the `path` argument as given. S08-041 shows the
   host-resolved parent directory.

## Alternatives Considered

- **One driver call per `edits` entry.** This would require multiple
  prompts and captures for an atomic edit.
- **Report "No match" as `TextResultForLlm` only.** Callers also need
  a stable error value, which the invocation seam previously could not carry.
- **Read the flag inside `BuiltinToolPlan`.** `Galaxy.Base` has no
  access to session flags, so the fact is passed in.

## Consequences

- `create` and `edit` are implemented behind the driver. Model-facing
  dispatch remains with the end-to-end file-tool integration; the
  plan-mode gate is later work.
- Rewind removes a newly created file and restores edited bytes after a
  successful write, using the existing capture and ownership checks.
- `IFileEffectInvocation.Failure` has one more argument, so every adapter
  must pass an error or `nil`.
- The P03.115 name-rule test must cover `create` and `edit` when that
  slice lands.
