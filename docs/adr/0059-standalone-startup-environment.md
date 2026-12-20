# ADR-0059: Standalone startup environment

- **Status:** Accepted
- **Date:** 2026-12-19

## Context

The [standalone executable](0052-standalone-stdio-executable.md) must prepare
its environment before host startup snapshots it and before starting
children. Embedded callers retain control of their own environment.

## Decision

- Resolve user settings with the [existing source precedence](0056-settings-precedence-and-layers.md)
  and only the validated config sources from the [wrapper launch plan](0029-wrapper-argument-parser-and-diagnostics.md).
  There is no implicit source. Only `proxyUrl` and `proxyKerberosServicePrincipal`
  can affect the environment; `dynamicRetrieval` is not exported.
- Remove blank `HTTP_PROXY`/`HTTPS_PROXY` values in either listed case.
  Any non-blank value in either pair suppresses the saved proxy for both
  schemes. Ignore `ALL_PROXY`. An explicitly present
  `GALAXY_PROXY_KERBEROS_SPN` suppresses the saved SPN; no other spelling is
  defined on case-sensitive platforms.
- Validate the entire typed change set before applying it, removing names
  before setting values. Update both the managed and Unix native process
  environments. Emit S01-025 on stderr only after applying a saved proxy.
  On failure, emit S01-009 with an S01-028 reason and exit 1 before starting
  the host. Do not include an exception or an environment value in the error.

## Spec gaps and conservative choices

- The temporary directory's location and lifetime are unspecified. Use a
  fresh directory under the validated private data directory, not an
  inherited temp location. Create it with mode `0700` on Unix or a protected,
  inheritable owner/SYSTEM/Administrators DACL on Windows. Remove it on
  ordinary exit if empty; do not recursively delete a child's files.
- The diagnostic specifies credential redaction but not its rendering.
  Display only a parsed proxy origin with userinfo masked; omit the path,
  query and fragment, and redact the entire value when it cannot be parsed
  safely. Preserve the original value in the environment. Treat blank saved
  strings as absent; only the HTTP(S) proxy variables have a blank-removal rule.
- No dedicated error reason exists for directory creation or OS environment
  writes. Report the generic resolution rejection without exposing OS error
  text. A write failure exits without starting a host or attempting rollback.

## Consequences

Standalone children inherit the same proxy settings and private `TMPDIR` as
the host. Schema-only and embedded launches are unchanged. This step does not
perform proxy authentication or grant sandbox permissions itself.
