# ADR-0059: Standalone startup environment

- **Status:** Accepted
- **Date:** 2026-12-19

## Context

The [standalone executable](0052-standalone-stdio-executable.md) must resolve
startup settings for host and child consumers. Embedded callers retain control
of their own environment.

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
- Validate the entire typed change set, then pass an explicit overlay to the
  host's initial and live proxy reads and to the containment supervisor launch.
  Removals mask inherited values; assignments win over removals of the same
  name. Only the supervisor's launch constructs its inherited environment and
  applies the overlay. The supervisor gets `TMPDIR` and any proxy or SPN
  overrides through its explicit child environment, so no native `setenv` is
  needed. Driver environments still come from the execution request.
- Hand off S01-025 to a background stderr writer only after resolving a saved
  proxy. Neither a blocked sink nor a sink failure holds up startup or process
  exit. If startup setting preparation fails, emit S01-009 with an S01-028
  reason and exit 1 before starting the host. Do not include an exception or an
  environment value in the error.

## Choices within the spec

- Create a fresh directory relative to the data-directory handle, after
  validating that handle's ownership and privacy. Pin the Unix parent with
  `O_PATH` on Linux or `O_SEARCH` on macOS, without requiring read access.
  Verify the created directory through its handle: use mode `0700` on Unix
  or a protected owner/SYSTEM/Administrators DACL on Windows whose grants
  are inheritable.
  If a restrictive umask prevents opening the child for reading on Linux,
  restore owner access on its `O_PATH` descriptor with `fchmodat2` and
  `AT_EMPTY_PATH`. If the syscall fails, use the procfs link to that same
  descriptor. Verify that the reopened child still matches the pinned inode.
  On ordinary exit, remove only the empty original directory using the
  pinned parent on Unix. On Windows, obtain the current path from the
  metadata handle, open it with delete access without following a final
  reparse point, and verify that both handles identify the same directory
  before requesting deletion. The supervisor's `TMPDIR` remains a path;
  its integrity relies on the validated data directory's privacy and the path
  continuing to name that directory. Unix containment sockets keep their
  separately chosen directory to avoid the socket path-length limit.
- Display only a parsed proxy origin with userinfo masked; omit the path,
  query and fragment, and redact the entire value when it cannot be parsed
  safely. Preserve the original value in the environment. Treat blank saved
  strings as absent; only the HTTP(S) proxy variables have a blank-removal rule.
- Use the generic resolution rejection for directory creation failures, without
  exposing OS error text.

## Consequences

Standalone startup does not mutate the host process environment or warm the
managed environment cache on Unix NativeAOT. The `linux-x64` publish smoke
uses an out-of-band native write to an unrelated inherited logging knob: if
startup had already copied the environment, the host would not enable file
logging. The smoke also checks the effective proxy and private directory
lifecycle. In the same CI step, a NativeAOT build with the non-shipping test
hooks checks a separate inherited canary after the host has initialized, then
launches containment through that host and checks the real supervisor's
`TMPDIR`, proxy and SPN environment. A negative run deliberately warms the
managed cache between the early read and host initialization and must fail the
late check. On timeout, the smoke stops the separately tracked supervisor and
bounds the stderr drain. The diagnostic publish directory is removed even if
publishing or verification fails.

Schema-only and embedded launches are unchanged. This step does not perform
proxy authentication or grant sandbox permissions itself.
