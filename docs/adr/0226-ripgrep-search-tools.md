# ADR-0226: Ripgrep Search Tools

- **Status:** Accepted
- **Date:** 2026-12-31

## Context

`grep` (also offered as `rg` with the apply-patch tool set) searches file
contents. `glob` finds files by name. Both need the workspace's execution
target, separate read decisions for each root, and a bounded process lifetime.

## Decision

- Start ripgrep directly through the execution router, without a shell or a
  ripgrep configuration file. Preserve the argument spelling separately from
  the resolved path used for the read decision. The implicit root is `.`.
  Windows UNC and device paths are refused, including resolved links to them.
- Ask for a read decision for every path, in input order, before reporting
  missing paths or unsupported file kinds, or spawning. Missing and special
  paths use a kind-neutral intention. Resolve paths against the working
  directory, not the primary member's root. P03 supports only the local
  execution target; reject paths or resolved links assigned to another
  target rather than running them with a host path. Follow the
  attached-shell precedent and deny when the session has no permission
  responder. The shared responder hookup and partial-error preview are
  tracked in [intergalactive/galaxy#838](https://github.com/intergalactive/galaxy/issues/838).
- Give each ripgrep invocation 20 seconds using the runtime clock. On
  cancellation, kill and dispose of the owned process before settling. Cap
  stdout and stderr independently at 1 Mi UTF-16 code units (2 MiB of
  decoded text per stream). If either limit is exceeded, cancel, kill and
  dispose of the process and return a failure rather than partial output.
  Disk spilling is deferred. For ripgrep errors within the cap, keep raw
  rows and report partial results with up to three error lines and an
  omitted-line count.
- Resolve an explicit bundle under `ripgrep/bin/<platform>-<arch>/rg` (`rg.exe`
  on Windows) without a `PATH` fallback. For unbundled installs, probe beside
  the runtime library, then absolute entries on the runtime's `PATH`. The
  shell `USE_BUILTIN_RIPGREP` opt-out does not change tool resolution.
- Stage pinned, verified ripgrep assets and notices per RID at release
  packaging time, not during every CI build. The release ownership and asset
  source are pending in [intergalactive/galaxy#837](https://github.com/intergalactive/galaxy/issues/837).
  Unit tests use a recording execution target. The integration test uses
  ripgrep on `PATH` and skips cleanly when no executable is available.

## Alternatives Considered

- Running `rg` through a command string would add shell quoting and shell
  initialization to an operation whose input is already a structured argv.
- Checking binaries into the source tree or downloading them on every test
  run would increase repository or CI cost without testing permission and
  timeout behavior any better.

## Consequences

The raw search tools share a process and permission pattern while retaining
distinct output modes and messages. Credential protection and grouped
output are separate work; only the credential-guard description switch
exists here, and it defaults off.
