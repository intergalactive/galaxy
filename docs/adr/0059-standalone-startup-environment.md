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
  defined on case-sensitive platforms. Startup reads these names through the
  operational knob registry, without proxy normalization or case fallback.
- Validate the entire typed change set before applying it, removing names
  before setting values. Update both the managed and Unix native process
  environments. Hand off S01-025 to a background stderr writer only after
  applying a saved proxy. Neither a blocked sink nor a sink failure holds
  up startup or process exit.
  If environment application fails, emit S01-009 with an S01-028 reason and
  exit 1 before starting the host. Do not include an exception or an
  environment value in the error.

## Choices within the spec

- Create a fresh directory relative to the data-directory handle, after
  validating that handle's ownership and privacy. Pin the Unix parent with
  `O_PATH` on Linux or `O_SEARCH` on macOS, without requiring read access.
  Verify the created directory through its handle: use mode `0700` on Unix
  or a protected owner/SYSTEM/Administrators DACL on Windows whose grants
  are inheritable.
  On ordinary exit, remove only the empty original directory using the
  pinned parent on Unix. On Windows, obtain the current path from the
  metadata handle, open it with delete access without following a final
  reparse point, and verify that both handles identify the same directory
  before requesting deletion. The exported `TMPDIR` remains a
  path; its integrity relies on the validated data directory's privacy and
  the path continuing to name that directory. The exported path has the same
  integrity as the validated data-directory path, which launch checks already
  rely on.
- Display only a parsed proxy origin with userinfo masked; omit the path,
  query and fragment, and redact the entire value when it cannot be parsed
  safely. Preserve the original value in the environment. Treat blank saved
  strings as absent; only the HTTP(S) proxy variables have a blank-removal rule.
- Use the generic resolution rejection for directory creation or OS
  environment write failures, without exposing OS error text. A write
  failure exits without starting a host or attempting rollback.

## Consequences

Standalone children inherit the same proxy settings and private `TMPDIR` as
the host. Schema-only and embedded launches are unchanged. This step does not
perform proxy authentication or grant sandbox permissions itself.
