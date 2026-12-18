# S5: OS keychain round-trip and no file fallback

- **Spike:** S5
- **Overall Verdict:** `go`
- **Toolchain:** `.NET SDK 11.0.101`, `Gsharp.NET.Sdk 0.6.85`, Release JIT and NativeAOT
- **CI Run:** https://github.com/intergalactive/galaxy/actions/runs/50106104469/attempts/1

Use the native keychain on all eight targets. If the OS store is unavailable,
report that condition instead of writing a fallback file. Windows callers must
account for the credential size limit.

## Target Verdicts

All eight [workflow](../../.github/workflows/spike-s5.yml) artifacts reported
`runnerMode: native`, `status: pass` and exit code `0` on 2026-12-17 UTC at
commit `9d6a85cca8b3114fb9718772453ab0792bf270ea`. The counts below describe
that run, before the review regressions listed below were added.

| RID | Verdict | CI Run | Tests executed | Elapsed |
| --- | --- | --- | ---: | ---: |
| `linux-x64` | `pass` | https://github.com/intergalactive/galaxy/actions/runs/50106104469/attempts/1 | 13 | 53 s |
| `linux-arm64` | `pass` | https://github.com/intergalactive/galaxy/actions/runs/50106104469/attempts/1 | 13 | 38 s |
| `linux-musl-x64` | `pass` | https://github.com/intergalactive/galaxy/actions/runs/50106104469/attempts/1 | 13 | 45 s |
| `linux-musl-arm64` | `pass` | https://github.com/intergalactive/galaxy/actions/runs/50106104469/attempts/1 | 13 | 40 s |
| `osx-x64` | `pass` | https://github.com/intergalactive/galaxy/actions/runs/50106104469/attempts/1 | 12 | 195 s |
| `osx-arm64` | `pass` | https://github.com/intergalactive/galaxy/actions/runs/50106104469/attempts/1 | 12 | 70 s |
| `win-x64` | `pass` | https://github.com/intergalactive/galaxy/actions/runs/50106104469/attempts/1 | 11 | 102 s |
| `win-arm64` | `pass` | https://github.com/intergalactive/galaxy/actions/runs/50106104469/attempts/1 | 11 | 111 s |

## Native findings

- **[Linux](Spike.S5.Tests/LinuxKeychainTests.gs):** On glibc and musl,
  `libsecret` interoperated with `secret-tool` in an isolated GNOME Keyring
  session. The default collection matched `service` and `username`. ASCII,
  Unicode and 4 KiB secrets survived round-trip, overwrite and deletion.
  `secret_service_get_sync(SECRET_SERVICE_OPEN_SESSION)` requires a live
  D-Bus Secret Service. Missing or unreachable buses and file-backed backend
  overrides returned `unavailable` (exit 3) without creating fallback files.
- **[macOS](Spike.S5.Tests/MacOsKeychainTests.gs):** `Security.framework`
  generic passwords in a temporary unlocked keychain supported `SecItemAdd`,
  `SecItemCopyMatching`, `SecItemUpdate` and `SecItemDelete` for the same
  payloads. An empty home returned `unavailable` without writing files.
- **[Windows](Spike.S5.Tests/WindowsKeychainTests.gs):** CredMan generic
  credentials round-tripped ASCII and Unicode values and accepted exactly
  `CRED_MAX_CREDENTIAL_BLOB_SIZE` (2,560 bytes of UTF-16LE). The 4 KiB ASCII
  test value required 8,192 bytes of UTF-16LE and returned `secret_too_large`
  (exit 5) without falling back to disk.

## Review regressions

- Linux binds lookup, store, clear and search to the open D-Bus service.
  The [live keyring test](Spike.S5.Tests/scripts/linux-keyring-roundtrip.sh)
  verifies that Flatpak and Snap indicators force all four actions to return
  `unavailable` without creating files, even with `SECRET_BACKEND=service`.
- A live session does not imply an unlocked collection. Both
  [Linux](Spike.S5.Keychain/LinuxLibSecretBackend.gs) `get` (on a `NULL` lookup
  without a `GError`) and `delete` (after both `TRUE` and `FALSE` clears) run a
  metadata-only [`secret_service_search_sync`](https://gnome.pages.gitlab.gnome.org/libsecret/method.Service.search_sync.html)
  with `SECRET_SEARCH_ALL` only so locked matches return `unavailable` instead
  of `not_found` or `deleted`. `SECRET_ERROR_ALREADY_EXISTS` (4) is an operation error.
- [Linux](Spike.S5.Keychain/LinuxLibSecretBackend.gs) (`secret_value_get` +
  `UTF8Encoding(false, true)`), [macOS](Spike.S5.Keychain/MacOsSecurityBackend.gs)
  (`UTF8Encoding(false, true)`), and [Windows](Spike.S5.Keychain/WindowsCredManagerBackend.gs)
  (even-length check + `UnicodeEncoding(false, false, true)`) all reject
  malformed secrets from other clients and clear managed byte buffers in `finally`.
- [CredMan targets](Spike.S5.Keychain/WindowsCredManagerBackend.gs) now use
  `galaxy.v1.<service-hex>.<account-hex>`, with each UTF-8 component encoded
  in uppercase hex. This preserves component boundaries and case distinctions
  despite case-insensitive target matching. [Portable tests](Spike.S5.Tests/AbiLayoutTests.gs)
  check the exact encoding; Windows tests exercise independent storage and deletion.

## G# Gaps

No planned slice requires the C#-style `partial` form. The keychain backends
avoid it, and the fixture checks the NativeAOT publish for trimming and AOT
warnings.

| Gap | Upstream issue | First waiting slice | S5 workaround |
|---|---|---|---|
| C#-style bodyless `partial` methods annotated with `@LibraryImport` fail with `GS0609` in SDK `0.6.85`. Ordinary non-`partial` `@LibraryImport` declarations use native G# lowering and are supported. | [DavidObando/gsharp#6592](https://github.com/DavidObando/gsharp/issues/6592) | None | Use blittable `@DllImport` declarations and explicit symbol resolution, as recorded in the [local verification notes](NOTES.md). |
