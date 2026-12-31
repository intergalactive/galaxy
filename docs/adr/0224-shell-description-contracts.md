# ADR-0224: Render shell guidance from platform and notification capability

- **Status:** Accepted
- **Date:** 2026-12-31
- Slice: P03.116

## Context

[ADR-0223](0223-shell-tool-results.md) introduced one shell tool
family per platform. Models need matching descriptions, input guidance, and
instructions, including whether to wait for notification or read in a loop.

## Decision

- Keep the tool plan and schemas as the source of names, argument structure,
  and wait bounds. Compose standard guidance once for each combination of
  shell platform and notification capability: Windows gets PowerShell 7.x,
  Linux gets Bash with `apt`, and other hosts get Bash without `apt`.
- Read the effective notification capability from the shell manager. For warm
  resume, build the tool surface with the incoming capability before committing
  it. Include the rendering facts in the prepared-prompt cache inputs. Tool
  instructions stay separate from the function description and parameter
  descriptions; they do not capture a repository path or working directory.
- Keep the tag catalog in the tool layer so both shell text and the runtime
  can use it without duplicating markers. The prompt purity gate scans the
  shared formatter itself; the tool-plan gate permits only invariant wait
  formatting and bounded, in-memory schema annotation. Bash alone includes
  the refusal block for shell expansion that tries to hide or construct commands.
- Check the original prose with named directive predicates, word-count
  bounds, and a golden for the complete variant matrix. The existing tool
  array golden also covers wire serialization. To refresh after reviewing
  an intentional change, run the `ToolSurfaceProbe` fixture explicitly:
  no arguments for the tool array, or `--shell-descriptions` for the text
  matrix. Tests never regenerate goldens.

## Alternatives Considered

- Maintain six independent text templates. Sharing the common blocks keeps
  unrelated instructions from drifting across variants.
- Put all guidance into the function description. Separating instructions
  preserves their placement in the system prompt.

## Consequences

This changes text and schema annotations only; it does not enable detached
execution, PTY input, or additional shell tools. Guidance deduplication is
also deferred. No fixed result wording or replay normalizations change.
