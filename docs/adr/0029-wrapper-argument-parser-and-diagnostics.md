# ADR-0029: Wrapper argument parser and diagnostics

- **Status:** Accepted
- **Date:** 2026-12-18

## Context

The standalone wrapper owns executable switches. Host startup receives only
launch options, as a JSON string array. The wrapper must reject bad inputs
before publishing output, changing the current directory, or starting a host.

## Decision

- Scan argv once, from left to right. Value-taking flags accept a separate
  value or an inline `=value`; a dash-prefixed token (other than `-` itself)
  following a value-taking flag is not consumed as its value. Use `=` for a
  literal dash-prefixed value. Empty values are errors except for `--log-dir`,
  whose explicit empty value requests the default. Switches take no value.
  Keep the entire token for unknown arguments, including any `=value`.
- After the scan, check transport conflicts in this order: S01-005, S01-033,
  S01-006, S01-048, S01-050, S01-057, S01-058. The rule set is explicit even
  though only stdio and framing are recognized today. Future transport
  switches still produce an argument error instead of reaching a conflict.
  Schema selection is then checked as a single option, followed by framing
  via [FramingSelector](0024-content-length-and-ndjson-framing.md). An
  unsupported or missing argument wins over all these checks.
- Validate the supported host options in order: data directory presence,
  absolute path, existence and ownership/privacy; ordered config sources;
  secret-store availability; proxy mode; offline host rules; and finally log level.
  Only `memory` is available. `file`, `encrypted-file`, and `os-keychain`
  report S01-040 until those stores ship. Other supported options retain their
  documented values, including both proxy modes; their effects belong to launch.
  An absolute `--data-dir` or `--config-source` containing U+0000 is rejected
  before directory lookup with S01-036 or S01-039, respectively, even when
  the prefix names an existing directory. A later `--data-dir` does not
  mask a NUL in an earlier occurrence.
  A data directory must already exist and belong to the current user; on Unix
  its group and other permission bits must be clear. On macOS, those bits do
  not capture extended ACLs: the wrapper also rejects allow or inheritable
  entries with S01-037, but permits non-inheritable deny entries. macOS
  checks owner, mode and ACL on the same search-only descriptor without
  following a final symlink or requiring permission to list the directory.
  An unset ACL is accepted. On Windows,
  the wrapper rejects a missing DACL or an allow ACE that grants any right on the
  directory to a principal other than the owner, Local System or built-in
  Administrators. This includes inherited ACEs that apply to the directory
  itself, but ignores `InheritOnly` ACEs such as `CREATOR OWNER` templates.
  Deny ACEs do not offset allow ACEs; the scan fails closed rather than
  computing effective access. Windows uses the same S01-037 diagnostic.
  The interim Windows scan is superseded by the revision below.
  Path preflight does not pin the directory for subsequent startup. It does
  not probe the OS keychain or open a secret store.
- Use ordinal flag and value spellings. Where the contract is silent about
  duplicate scalar flags, the last value is the effective value; schema
  selection must still be the only option. For optional offline ports, IPv6
  with a port requires brackets; a bare IPv6 literal specifies no port. A
  numeric port is in `0`–`65535`; scoped addresses are not admitted by this
  parser. DNS names must pass IDNA validation with STD3 ASCII rules. Host
  validation does not resolve DNS.
- Encode only launch options in `argv_json`, in input order and canonically
  as `--flag=value` for value-taking flags, so both spellings are equivalent
  and inline dash-prefixed values stay unambiguous. Repeated config and
  offline-host values retain their order. The wrapper keeps `-C`, framing and
  schema selection separate. The sole `--build-identity` probe remains
  unchanged. `default` is not a wrapper log level: the accepted list follows
  [the wrapper decision](https://github.com/intergalactive/galaxy/issues/28)
  rather than the CLI's broader vocabulary.
- Format every error with the [string catalog](0039-tier2-string-catalog-and-test-map.md).
  Escape caller text before substitution as a JSON string body: quotes,
  backslashes, LF, CR and TAB get the standard short escapes; other C0 and C1
  controls, DEL, U+2028, U+2029 and unpaired UTF-16 surrogates use upper-case
  `\uXXXX`. Valid surrogate pairs are emitted as their UTF-8 scalar. Emit only the
  first error as UTF-8 `galaxy-runtime: <text>` on stderr; return `1`. Exit `2`
  remains reserved for the daemon lock.
- An opt-in test build replaces the entry point at source selection, using
  [the existing test clock](0002-deterministic-test-harness-and-clock-hook.md)
  through the [knob registry](0028-environment-knob-registry.md). Named
  `framing` and `log-level` faults exercise the same reporter. The harness
  starts at Unix epoch and advances one second after the client's READY message
  to release a fault. The test project builds and caches the hook-enabled
  wrapper alongside the clock fixture; the test does not invoke a build.
  One outer watchdog diagnoses hangs without timing the socket handshake.
  Non-test builds do not compile that entry point or its hook implementation.

## Revision — 2026-12-19

[#111](https://github.com/intergalactive/galaxy/issues/111) requires ownership
by the current user and privacy. Inspect the final directory entry without
following a symlink or reparse point; do not inspect existing descendants.
Unix still requires mode bits `077` clear. macOS also rejects any allow
entry and any inheritable entry, but accepts non-inheritable denies.
Overlong paths are unusable (S01-036), not unsafe (S01-037).

On Windows, a null DACL fails and an empty DACL passes. Every allow ACE
must name the current user, OWNER RIGHTS, SYSTEM, or BUILTIN\Administrators.
CREATOR OWNER is allowed only on inherit-only ACEs. Inheritable and
inherit-only allows are checked as well as direct allows, since newly
created files can inherit those grants. Unknown ACE types fail closed;
denies never offset allows. S01-037 is unchanged.

The CLI home creation slice must create a missing home at `0700` on Unix.
On Windows it must create it with a protected DACL granting full control
only to the current user, SYSTEM, and BUILTIN\Administrators, with object
and container inheritance enabled for all three grants.

## Consequences

Parsing produces a launch plan without starting a server, applying `-C`,
reading launch environment knobs, or writing schema bytes. Those actions,
keychain and secret-store opening, file logging, idle-timeout warnings, and
additional flags stay with their owning startup or transport work.
[The metadata-rewrite reproducer](https://github.com/intergalactive/galaxy/issues/27)
does not apply to ordinary builds. The wrapper uses existing project
references and source selection; no post-compile rewrite or type forwarders
are needed.
