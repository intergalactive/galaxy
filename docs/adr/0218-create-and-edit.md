# ADR-0218: `create` and `edit`

- **Status:** Accepted
- **Date:** 2026-12-30
- **Builds on:** [ADR-0186](0186-file-effect-driver.md) (file-effect driver),
  [ADR-0214](0214-rewind-capture-seam.md) (rewind capture seam) and the
  edit matcher.

## Context

Spec 08 §9.4 and §9.5 define the split-style `create` and `edit` tools.
They sit on the file-effect driver, the unified diff and the edit matcher
(§11.3). The tools need these parts:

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
  - The resolver takes a `creating` mode, so a missing parent gives
    S08-041 instead of S08-174.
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
    `n` is the UTF-16 length after line-ending normalization (§11.4).
- **`edit`.**
  - The intention is `Edit file`.
  - A single edit uses the §11.3 matcher, with the per-call fuzzy ceiling
    and miss-feedback switch that the caller resolves. A miss reuses the
    text that `edit` already read, so it never adds a `read` prompt.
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
  instructions and the parameter texts for both tools. They follow the
  §9.4 and §9.5 contracts. The `edit` schema requires only `path`, and
  `edits` has `minItems` 1 and `maxItems` 50.
- **Ablation.** `BuiltinToolFacts.EditBatchingAblation` (default `false`)
  swaps the `edit` instructions for one sentence with no examples. A live
  session sets it from the session's `EDIT_BATCHING_EXAMPLES_ABLATION`
  flag. The prompt-input fingerprint records the switch only when it is
  on, so existing fingerprints don't change.
- **Names.** The P03.115 name-rule check isn't merged yet, so this slice
  has no test for it. `create` and `edit` are lower-case ASCII names with
  no separators, so they should pass that check.

### Interim choices (spec gaps)

Each of the following is a conservative choice until the spec settles it:

1. `edit` on a missing file returns S08-174. S08-032 belongs to the `view`
   slice and is not yet promoted.
2. A missing or non-string `path` resolves as an empty path, which gives
   S08-174. A missing `file_text` gives S08-174 with no write.
3. An `edits` value that is not an array, is empty, has more than 50
   entries or has a non-object entry gives S08-048 before any read.
4. If every `edits` entry is skipped (`old_str == new_str`), the result is
   S08-045. The `n` in S08-127 counts only the entries that were applied.
5. S08-129 names the first overlapping pair in entry order. Its line range
   is the shared character span. Two zero-width spans at the same offset
   count as overlapping. Changes that only touch, such as a whole-line
   deletion's line break, are checked again after merging.
6. The multiple-match message is `Multiple matches found for old_str
   starting with "<first line>" at lines <ranges>. ` followed by S08-047.
   The closest-region suffix is `\n\nClosest region (lines a-b):` followed
   by `\n<n>. <line>` lines. Neither is a catalog text.
7. Result texts show the `path` argument as given. S08-041 shows the
   host-resolved parent directory.
8. The S08-044 success text does not show the edited region under
   `EDIT_RESULT_FEEDBACK`.
9. The match kind and level are recorded once the entry is located, even if
   the call is later denied.
10. Failures found before the driver runs report a duration of 0.
11. No model-facing turn wiring: `RuntimeTurnToolPhase` doesn't register
    file mutation yet. This is the same pattern as the matcher and rewind
    slices.

## Alternatives Considered

- **One driver call per `edits` entry.** This would raise several
  prompts and capture several times, which §9.5 rules out.
- **Report "No match" as `TextResultForLlm` only.** Spec 08 §9.5 names
  the `error` values, and the invocation seam had no way to carry them.
- **Read the flag inside `BuiltinToolPlan`.** `Galaxy.Base` has no
  access to session flags, so the fact is passed in.

## Consequences

- `create` and `edit` are complete behind the driver and ready for turn
  wiring and the plan-mode gate.
- `IFileEffectInvocation.Failure` has one more argument, so every adapter
  must pass an error or `nil`.
- The P03.115 name-rule test must cover `create` and `edit` when that
  slice lands.
