# CI Runner Record

This document is the single source of truth for the Galaxy CI target matrix,
runner modes (`native` vs `cross-build-only`), and OS sandbox backend runner
requirements. `tools/Galaxy.SpikeCheck` (`galaxy-spikecheck`) parses the
**Target Matrix** table directly when validating spike verdicts and spike-job
result JSON files.

The table is the full catalog, not the set required for every PR. See
[ADR-0114](../docs/adr/0114-pr-rid-selection.md) for the default PR legs
and how maintainers can request extra targets.

## Target Matrix

| RID | Mode | Runner | Substitute Host | Notes |
| --- | --- | --- | --- | --- |
| `linux-x64` | `native` | `ubuntu-24.04` | — | Native Linux glibc x64 GitHub-hosted runner; runs full test suite, NativeAOT, ReadyToRun, and `IdentityProbe`. |
| `linux-arm64` | `native` | `ubuntu-24.04-arm` | — | Native Linux glibc arm64 GitHub-hosted runner; runs full test suite, NativeAOT, ReadyToRun, and `IdentityProbe`. |
| `linux-musl-x64` | `native` | `ubuntu-24.04` (`alpine:3.21`) | — | Native Linux musl x64 execution inside an `alpine:3.21` container on `ubuntu-24.04`; runs full test suite, NativeAOT, ReadyToRun, and `IdentityProbe`. |
| `linux-musl-arm64` | `native` | `ubuntu-24.04-arm` (`alpine:3.21`) | — | Native Linux musl arm64 execution inside an `alpine:3.21` container on `ubuntu-24.04-arm`; runs full test suite, NativeAOT, ReadyToRun, and `IdentityProbe`. |
| `osx-arm64` | `native` | `macos-15` | — | Native macOS Apple Silicon arm64 GitHub-hosted runner; runs full test suite, NativeAOT, ReadyToRun, `IdentityProbe`, and ad-hoc `codesign` verification. |
| `win-x64` | `native` | `windows-2025` | — | Native Windows x64 GitHub-hosted runner; runs full test suite, NativeAOT, ReadyToRun, `IdentityProbe`, and `NotSigned` Authenticode verification. |
| `win-arm64` | `native` | `windows-11-arm` | — | Native Windows arm64 GitHub-hosted runner; runs full test suite, NativeAOT, ReadyToRun, `IdentityProbe`, and `NotSigned` Authenticode verification. |

Product, benchmark, and spike jobs provision the Alpine SDK through
[`install-musl-sdk.sh`](install-musl-sdk.sh). It downloads the official SDK
archive with bounded HTTPS retries and verifies its pinned SHA-512 from
[Microsoft's release metadata](https://builds.dotnet.microsoft.com/dotnet/release-metadata/11.0/releases.json)
before extraction. It never downloads or executes a bootstrap installer.
Update both RID checksums when updating the SDK version. The installed SDK
and native musl RID must match exactly before any build runs.

## Pinned benchmark runners

The nightly enforcing benchmark matrix is off by default. After both Linux
and Windows x64 runners are online and accessible to this repository with
the `self-hosted`, `galaxy-bench-pinned`, `X64`, and respective `Linux` or
`Windows` labels, set the repository Actions variable
`GALAXY_BENCH_PINNED_RUNNERS` to `true`. If either runner is deprovisioned,
unset the variable or set it to `false` to skip the matrix before it queues.
See [ADR-0201](../docs/adr/0201-opt-in-pinned-benchmark-runners.md) and
[intergalactive/galaxy#214](https://github.com/intergalactive/galaxy/issues/214).

Native Unix product runners with at least four effective logical CPUs use
two MSBuild workers for `dotnet test --no-build`; other runners or an
unavailable CPU count use one. The Unix helper uses `nproc`, caps it by
visible Linux cgroup CPU quotas (including in Alpine), and falls back to
macOS `sysctl`. Both Windows legs (`win-x64` and `win-arm64`) stay serial.
Test projects retain separate result directories, and product publishing
waits for the test run to finish. Test selection and evidence requirements are unchanged.

## Cross-Build-Only Policy

A target marked `cross-build-only` compiles and links unsigned NativeAOT (`aot`)
and self-contained ReadyToRun (`r2r`) executables on the recorded substitute
host, but **never executes target-OS runtime assertions**.

- A `cross-build-only` build is **never** a passing check for OS-dependent
  runtime behavior: Unix process-group teardown (`S3`), Windows process-tree
  teardown and job objects (`S4`), credential / keychain storage (`S5`), or OS
  sandbox backends.
- `galaxy-spikecheck` enforces that spikes `S3`, `S4`, and `S5` never record
  `pass` or `pass-with-workaround` on any `<rid>` whose mode in the table above
  is `cross-build-only`; those targets must remain `not-run` until a native
  hosted or self-hosted runner executes them.

## OS Sandbox Backends (P14)

| Sandbox Backend | Target RIDs | Hosted Runner Capability | Required Runner Topology | Notes |
| --- | --- | --- | --- | --- |
| Linux Bubblewrap / Landlock | `linux-x64`, `linux-arm64`, `linux-musl-x64`, `linux-musl-arm64` | Partial on hosted `ubuntu-24.04` / `ubuntu-24.04-arm` | Hosted for Landlock LSM checks; self-hosted Linux runner needed for unprivileged `bwrap` without `sudo` AppArmor relaxation | Linux 6.8+ kernels on `ubuntu-24.04` support Landlock directly, but Ubuntu 24.04 enables `kernel.apparmor_restrict_unprivileged_userns=1` by default, blocking unprivileged `bwrap` user namespaces unless relaxed or granted an AppArmor profile. Alpine containers also require unprivileged userns / `--privileged` or seccomp relaxation on the host daemon. |
| macOS Seatbelt | `osx-arm64` | Capable on hosted `macos-15` | Hosted (`macos-15`) | `sandbox-exec` / `sandbox_init` Seatbelt profiles run natively on standard GitHub-hosted macOS runners with no extra entitlements or self-hosted infrastructure. |
| Windows AppContainer / BaseContainer | `win-x64`, `win-arm64` | AppContainer capable on hosted `windows-2025`; BaseContainer requires self-hosted | Hosted `windows-2025` for x64 AppContainer; self-hosted Windows runner required for BaseContainer / Hyper-V isolation and any arm64 OS sandbox testing without hosted `windows-11-arm` | Win32 AppContainer APIs (`CreateAppContainerProfile`, `PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES`) work on standard Windows Server 2025 hosts without nested virtualization. Windows BaseContainer (`hcsshim` / Hyper-V container isolation) requires Windows container host features and base OS images not provisioned on standard GitHub-hosted runners. |
