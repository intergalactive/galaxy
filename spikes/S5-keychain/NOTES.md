# Spike S5 — OS Keychain Round-Trip and No-Fallback (Local Verification Notes)

> See the [S5 verdict](VERDICT.md) for the eight native CI results and platform limits.

## Scope Implemented

- `spikes/S5-keychain/Spike.S5.Keychain/` — Product-analyzer-enforced (`GalaxyEnforceProductAnalyzers=true`, `IsAotCompatible=true`, `IsTrimmable=true`, `JsonSerializerIsReflectionEnabledByDefault=false`) library and CLI executable supporting `--mode os-keychain --data-dir <dir> --action probe|put|get|delete` (plus `--fake-hang` for process-level clock-hook testing).
- `spikes/S5-keychain/Spike.S5.Tests/` — xUnit 2 test suite covering ABI struct layouts, deterministic 5 s `ManualTimeProvider` timeouts & process-wide lock serialization, and JIT + NativeAOT OS keychain round-trip and no-fallback verification across Linux, macOS, and Windows.
- S5 in [Toolchain checks](../../.github/workflows/toolchain-checks.yml) — Eight-target keyring-provisioned matrix emitting validated spike result JSON artifacts (Ubuntu `dbus-x11` + `gnome-keyring` + `libsecret-1-0` + `libsecret-tools` + `libglib2.0-bin`, Alpine `dbus` + `gnome-keyring` + `libsecret` + `glib`, macOS temporary unlocked keychain with parent-process state restoration, Windows Credential Manager) plus `validate-verdicts` enforcement via `galaxy-spikecheck`.

## Empirical Findings (Local `linux-x64`)

### 1. NativeAOT & ILLink Trimming (`0` `IL2xxx`/`IL3xxx` Warnings)

- `dotnet build spikes/S5-keychain/Spike.S5.Keychain/Spike.S5.Keychain.gsproj -c Release`: **0 warnings, 0 errors**.
- `dotnet publish ... -c Release -r linux-x64 -p:PublishAot=true`: **0 `IL2xxx`/`IL3xxx` warnings, 0 errors** (`IlcTreatWarningsAsErrors=true`).
- `dotnet publish ... -c Release -r linux-x64 --self-contained true -p:PublishTrimmed=true`: **0 `IL2xxx`/`IL3xxx` warnings, 0 errors** (`ILLinkWarningLevel=5`, `ILLinkTreatWarningsAsErrors=true`).

### 2. Linux `libsecret-1.so.0` Schema, Collection, Label, and Attributes

Verified live against `libsecret-1.so.0` + `libglib-2.0.so.0` + `gnome-keyring-daemon 50.0` inside an isolated `dbus-run-session` and inspected directly over D-Bus via `gdbus`:

- **Struct ABI sizes on 64-bit (`linux-x64`):**
  - `sizeof(SecretSchemaAttribute)` = **16 bytes** (`Name` at offset 0, `Type` at offset 8).
  - `sizeof(SecretSchema)` = **592 bytes** (`Name` at 0, `Flags` at 8, `Attributes[32]` at 16..528, `Reserved` at 528, `Reserved1..7` at 536..584).
  - `sizeof(GError)` = **16 bytes** (`Domain` at 0, `Code` at 4, `Message` at 8).
  - `sizeof(CREDENTIALW)` = **80 bytes** (`CredentialBlobSize` at 32, `CredentialBlob` at 40, `UserName` at 72).
- **Schema name & flags:**
  - `name = "org.freedesktop.Secret.Generic"`
  - `flags = SECRET_SCHEMA_DONT_MATCH_NAME` (`2`)
  - Attributes declared: `{"service", SECRET_SCHEMA_ATTRIBUTE_STRING (0)}`, `{"username", SECRET_SCHEMA_ATTRIBUTE_STRING (0)}`, terminated by `{NULL, 0}`.
- **Does `libsecret` add `xdg:schema` internally?**
  - **Yes.** When storing via `secret_service_store_sync` with caller `GHashTable` containing **only** `service` and `username`, `libsecret` internally adds `'xdg:schema': 'org.freedesktop.Secret.Generic'` to the D-Bus Secret Service item attributes.
  - Observed D-Bus inspection of stored item under `/org/freedesktop/secrets/aliases/default` (`/org/freedesktop/secrets/collection/login/*`):
    - Label: `'<service>/<account>'`
    - Attributes: `{'service': '<service>', 'username': '<account>', 'xdg:schema': 'org.freedesktop.Secret.Generic'}` (exactly 3 attributes; no extra caller attributes).
  - Setting `SECRET_SCHEMA_DONT_MATCH_NAME` (`2`) ensures lookups and deletes match strictly on `(service, username)` regardless of `xdg:schema`, guaranteeing bidirectional compatibility with `secret-tool store` / `secret-tool lookup` (`org.freedesktop.Secret.Generic`) and other Secret Service clients.
- **Locked keyring & file-fallback refusal:**
  - When `DBUS_SESSION_BUS_ADDRESS` is unset, `libsecret` otherwise attempts to spawn `dbus-launch`; checking `DBUS_SESSION_BUS_ADDRESS` up front fails closed immediately (`STATUS=unavailable`, exit code `3`, 0 files in `--data-dir`).
  - All 4 operations (`probe`, `put`, `get`, `delete`) reject file-backed overrides (`SECRET_BACKEND` other than `service`, `SECRET_FILE_TEST_PATH`, `SECRET_FILE_TEST_PASSWORD`) and Flatpak or Snap indicators even with `SECRET_BACKEND=service`. The portal can take priority over that override.
  - Each operation holds the `SecretService*` from `secret_service_get_sync(SECRET_SERVICE_OPEN_SESSION)` through store, lookup, clear or follow-up search. The `secret_service_*_sync` calls use this handle directly rather than asking password helpers to select a backend. The bindings and `SecretValue` ownership were checked against `libsecret-1-dev` 0.21.7 (`secret-service.h`, `secret-value.h`, `Secret-1.gir`).
  - Transport errors and `SECRET_ERROR_PROTOCOL` / `SECRET_ERROR_IS_LOCKED` are `unavailable` (exit `3`); [`SECRET_ERROR_ALREADY_EXISTS` (4)](https://gnome.pages.gitlab.gnome.org/libsecret/enum.Error.html) is an operation error (exit `1`).
  - Both `get` (on a `NULL` lookup without a `GError`) and `delete` (after both `TRUE` and `FALSE` clears) run a metadata-only `secret_service_search_sync(..., SECRET_SEARCH_ALL)` check so locked matches return `unavailable` instead of `not_found` or `deleted`. Secrets are copied by explicit byte length from `secret_value_get`, decoded strictly with `UTF8Encoding(false, true)`, and zeroed in `finally`. The isolated `gdbus` regression verifies locked-collection outcomes under JIT and NativeAOT.
  - When `DBUS_SESSION_BUS_ADDRESS` points to a session where `gnome-keyring-daemon` is D-Bus-activated but **locked**, `secret_password_storev_sync` triggers `org.gnome.keyring.SystemPrompter` (`gcr-prompter`) and blocks synchronously waiting for GUI input.
  - Bounding all operations to 5 s on the injected `TimeProvider` with atomic `Pending -> Entered / TimedOut` arbitration while holding a single process-wide `SemaphoreSlim(1, 1)` on a dedicated background thread until an entered native call actually returns prevents unbounded hangs, prevents late-entry execution after timeout, and prevents overlapping native keychain calls.

### 3. Local `secret-tool` Availability

- `LinuxKeychainTests` runs bidirectional interop when `secret-tool` is on `PATH` and requires it with `GALAXY_S5_REQUIRE_SECRET_TOOL=1` (enabled on all Linux glibc and Alpine musl CI legs). The explicit service bindings passed locally with `secret-tool` 0.21.7 on `linux-x64`.

### 4. G# 0.6.85 Interop Gap Observed

- **`@LibraryImport` (C# P/Invoke source generator) is not supported in `Gsharp.NET.Sdk 0.6.85`:** Declaring a `partial` method with `@LibraryImport` fails compilation with `GS0609: Partial method '<Name>' has no implementing part; every partial method declared in G# must be implemented by exactly one part with a body.` because C# source generators (`Microsoft.Interop.LibraryImportGenerator`) do not synthesize G# partial method bodies.
- **AOT-safe workaround used in S5:** Pure-blittable `@DllImport` declarations (`nint`, `int32`, `uint32`, `uint8`, `ref BlittableStruct`, `out nint`) paired with `NativeLibrary.TryLoad`, `NativeLibrary.TryGetExport`, and `NativeLibrary.SetDllImportResolver` — compiles and publishes under NativeAOT (`PublishAot=true`) and ILLink (`PublishTrimmed=true`) with **0 `IL2xxx`/`IL3xxx` warnings** and zero reflection.
