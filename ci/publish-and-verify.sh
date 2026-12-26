#!/usr/bin/env bash
set -euo pipefail

: "${TARGET_RID:?TARGET_RID is required}"
[[ "$TARGET_RID" =~ ^[a-z0-9]+(-[a-z0-9]+)+$ ]] || { echo "ERROR: Invalid TARGET_RID." >&2; exit 1; }
RUNNER_MODE="${RUNNER_MODE:-native}"
CI_RUN_ID="${CI_RUN_ID:-${GITHUB_RUN_ID:-local}}"
EXPECTED_SHA="${EXPECTED_SHA:-${GITHUB_SHA:-}}"
PUBLISH_FORMS=()
for form in aot r2r; do
  case "$form" in
    aot) selected="${RUN_PUBLISH_AOT-${RUN_PUBLISH-true}}" ;;
    r2r) selected="${RUN_PUBLISH_R2R-${RUN_PUBLISH-true}}" ;;
  esac
  case "$selected" in
    true) PUBLISH_FORMS+=("$form") ;;
    false) ;;
    *) echo "ERROR: Publish selection for $form must be true or false." >&2; exit 1 ;;
  esac
done
publish_any=false
if [ -n "${PUBLISH_FORMS[*]-}" ]; then publish_any=true; fi
RUN_CONNECTION_TOKEN_PROBE="${RUN_CONNECTION_TOKEN_PROBE:-${RUN_PUBLISH:-true}}"
bin_root="artifacts/bin/${TARGET_RID}"

metrics_path=""
if [ "${CI_METRICS:-}" = "1" ]; then
  metrics_path="artifacts/ci-metrics/phases.jsonl"
  if mkdir -p "$(dirname "$metrics_path")" && : > "$metrics_path"; then
    package_cache="${NUGET_PACKAGES:-$HOME/.nuget/packages}"
    cache=cold
    if compgen -G "$package_cache/*" >/dev/null; then cache=warm; fi
    printf '{"cache":"%s"}\n' "$cache" >> "$metrics_path" || true
  else
    metrics_path=""
  fi
fi

phase() {
  if [ -n "$metrics_path" ]; then
    local timestamp
    timestamp="$(date +%s)" || return 0
    printf 'ci-phase: %s %s\n' "$1" "$timestamp"
    printf '{"phase":"%s","at":%s}\n' "$1" "$timestamp" >> "$metrics_path" || true
  fi
}

phase identity
if [ "$publish_any" = "true" ] || [ "$RUN_CONNECTION_TOKEN_PROBE" = "true" ]; then
  host_rid="$(dotnet msbuild src/galaxy-runtime/galaxy-runtime.gsproj -nologo -nr:false -getProperty:NETCoreSdkRuntimeIdentifier | tr -d '\r\n')"
  if [ "$TARGET_RID" != "$host_rid" ]; then
    echo "ERROR: Cannot publish for $TARGET_RID from $host_rid: the ECMAScript regex engine requires a native runner." >&2
    exit 1
  fi
fi

GIT_HEAD="$(git -c "safe.directory=*" rev-parse HEAD)"
if [ -n "$EXPECTED_SHA" ] && [ "$GIT_HEAD" != "$EXPECTED_SHA" ]; then
  echo "ERROR: git rev-parse HEAD ($GIT_HEAD) does not match EXPECTED_SHA ($EXPECTED_SHA)." >&2
  exit 1
fi
COMMIT_SHA="${EXPECTED_SHA:-$GIT_HEAD}"

VERSION_PREFIX="$(sed -n 's/.*<VersionPrefix>\([^<]*\)<\/VersionPrefix>.*/\1/p' version.props | head -n 1 | tr -d '[:space:]')"
if [ -z "$VERSION_PREFIX" ]; then
  echo "ERROR: Could not parse <VersionPrefix> from version.props." >&2
  exit 1
fi

MSBUILD_VERSION_ARGS=()
if [ -n "${GalaxyVersionSuffix:-}" ]; then
  MSBUILD_VERSION_ARGS+=("-p:GalaxyVersionSuffix=${GalaxyVersionSuffix}")
fi
if [ -n "${Version:-}" ]; then
  MSBUILD_VERSION_ARGS+=("-p:Version=${Version}")
fi

EFFECTIVE_VERSION="$(dotnet msbuild src/Galaxy.Base/Galaxy.Base.gsproj -nologo -nr:false ${MSBUILD_VERSION_ARGS[@]+"${MSBUILD_VERSION_ARGS[@]}"} -getProperty:Version | tr -d '\r\n' | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')"
if [ -z "$EFFECTIVE_VERSION" ]; then
  echo "ERROR: Could not resolve effective MSBuild Version." >&2
  exit 1
fi

echo "==> Target RID: $TARGET_RID | Mode: $RUNNER_MODE | VersionPrefix: $VERSION_PREFIX | Version: $EFFECTIVE_VERSION | Commit: $COMMIT_SHA | CI Run: $CI_RUN_ID"

if [ "$RUNNER_MODE" = "native" ]; then
  phase build
  echo "==> Building Galaxy.slnx (Release)"
  dotnet build Galaxy.slnx -c Release \
    ${MSBUILD_VERSION_ARGS[@]+"${MSBUILD_VERSION_ARGS[@]}"} \
    -p:GalaxyGitCommit="$COMMIT_SHA" \
    -p:GalaxyCiRunId="$CI_RUN_ID" \
    --nologo

  phase catalog
  echo "==> Verifying the interface string catalog and compiled test map"
  dotnet run --project tools/Galaxy.StringCatalog -c Release --no-build -- verify

  phase test
  echo "==> Running dotnet test Galaxy.slnx (Release)"
  test_filter=()
  case "${CI_CLEAN_BUILD_TIER:-full}" in
    full) ;;
    linux-proof|secondary)
      python3 ci/verify_test_tiers.py --record "$CI_CLEAN_BUILD_TIER"
      if [ "$CI_CLEAN_BUILD_TIER" = secondary ]; then
        selection="$(python3 ci/verify_test_tiers.py --secondary-filter)"
        [[ -n "$selection" ]]
        test_filter=(--filter "$selection")
      fi
      ;;
    *) echo "ERROR: Unknown clean-build tier." >&2; exit 1 ;;
  esac
  rm -rf test/*/TestResults
  set +e
  GALAXY_EXPECTED_CI_RUN_ID="$CI_RUN_ID" \
  GALAXY_EXPECTED_VERSION="$EFFECTIVE_VERSION" \
  dotnet test Galaxy.slnx -c Release --no-build -m:1 \
    ${test_filter[@]+"${test_filter[@]}"} \
    --blame-hang-timeout 10m --blame-hang-dump-type none \
    --logger "trx;LogFileName=results-${TARGET_RID}.trx" \
    --nologo
  test_rc=$?
  set -e
  if [ "$test_rc" -eq 0 ]; then phase test_evidence; else phase failed:test; fi

  mkdir -p "artifacts/trx/${TARGET_RID}"
  trx_count=0
  for trx in test/*/TestResults/*.trx; do
    if [ -f "$trx" ]; then
      proj_name="$(basename "$(dirname "$(dirname "$trx")")")"
      cp "$trx" "artifacts/trx/${TARGET_RID}/${proj_name}-results-${TARGET_RID}.trx"
      trx_count=$((trx_count + 1))
    fi
  done
  if [ "$test_rc" -ne 0 ]; then
    for results in test/*/TestResults; do
      [ -d "$results" ] || continue
      proj_name="$(basename "$(dirname "$results")")"
      while IFS= read -r -d '' sequence; do
        cp "$sequence" "artifacts/trx/${TARGET_RID}/${proj_name}-$(basename "$sequence")"
      done < <(find "$results" -type f -name 'Sequence_*.xml' -print0)
    done
    echo "ERROR: dotnet test failed with exit code $test_rc (available diagnostics staged)." >&2
    exit "$test_rc"
  fi
  if [ "$trx_count" -eq 0 ]; then
    echo "ERROR: No TRX files were produced on native leg $TARGET_RID." >&2
    exit 1
  fi
  echo "==> Collected $trx_count TRX file(s) into artifacts/trx/${TARGET_RID}"
fi

case "$RUN_CONNECTION_TOKEN_PROBE:$TARGET_RID" in
  true:linux-x64|true:linux-musl-x64|true:osx-arm64)
    phase connection_probe
    probe_root="$PWD/out/connection-token-probe-${TARGET_RID}"
    echo "==> Publishing full-trim NativeAOT connection token probe (${TARGET_RID})"
    dotnet publish test/Fixtures/ConnectionTokenProbe/ConnectionTokenProbe.gsproj \
      -c Release -r "$TARGET_RID" -nr:false --nologo \
      -p:PublishAot=true -p:TrimMode=full -p:UseArtifactsOutput=true \
      -p:ArtifactsPath="$probe_root" -o "$probe_root/bin-probe"
    for mode in cold warm warm-managed-only; do
      echo "==> Verifying connection token probe (${TARGET_RID}, ${mode})"
      env -i GALAXY_CONNECTION_TOKEN=synthetic-connection-token ANTHROPIC_API_KEY=synthetic-inherited-marker \
        "$probe_root/bin-probe/ConnectionTokenProbe" "$mode"
    done
    rm -rf "$probe_root"
    ;;
esac

rm -rf -- "$bin_root"
if [ "$publish_any" = "false" ]; then
  echo "==> Skipping executable publish and verification for ${TARGET_RID}."
  phase done
  exit 0
fi

for form in "${PUBLISH_FORMS[@]}"; do
  rm -rf -- "$PWD/out/publish-${form}-${TARGET_RID}"
  mkdir -p "$bin_root/$form"
done

publish_one() {
  local project_path="$1"
  local assembly_name="$2"
  local form root output destination executable regex_sidecar
  local form_args
  for form in "${PUBLISH_FORMS[@]}"; do
    root="$PWD/out/publish-${form}-${TARGET_RID}"
    output="${root}/out/${assembly_name}"
    destination="$bin_root/$form"
    executable="$destination/${assembly_name}-${TARGET_RID}-${form}"
    if [ "$form" = aot ]; then
      form_args=(-p:PublishAot=true)
    else
      form_args=(--self-contained true -p:PublishReadyToRun=true -p:PublishSingleFile=true
                 -p:IncludeNativeLibrariesForSelfExtract=true -p:EnableCompressionInSingleFile=true)
    fi
    phase "$form:$assembly_name"
    echo "==> Publishing ${assembly_name} (${TARGET_RID}, ${form})"
    dotnet publish "$project_path" -c Release -r "$TARGET_RID" \
      ${MSBUILD_VERSION_ARGS[@]+"${MSBUILD_VERSION_ARGS[@]}"} \
      "${form_args[@]}" -p:GalaxyBuildRid="$TARGET_RID" -p:GalaxyGitCommit="$COMMIT_SHA" \
      -p:GalaxyCiRunId="$CI_RUN_ID" -p:UseArtifactsOutput=true -p:ArtifactsPath="$root" -o "$output" --nologo

    if [ ! -f "$output/$assembly_name" ]; then
      echo "ERROR: Expected $form executable at $output/$assembly_name" >&2
      exit 1
    fi
    cp -p "$output/$assembly_name" "$executable"
    chmod +x "$executable"
    if [ "$assembly_name" = "galaxy-runtime" ]; then
      cp -p "$output/QuickJS-LICENSE.txt" "$output/UNICODE-LICENSE.txt" "$destination/"
      if [ "$form" = r2r ]; then
        regex_sidecar="libgalaxy_ecma_regex.so"
        if [ "$(uname -s)" = "Darwin" ]; then regex_sidecar="libgalaxy_ecma_regex.dylib"; fi
        cp -p "$output/$regex_sidecar" "$destination/"
      fi
    fi
  done
}

publish_one "src/galaxy-runtime/galaxy-runtime.gsproj" "galaxy-runtime"
publish_one "src/Galaxy.Cli/Galaxy.Cli.gsproj" "galaxy"
publish_one "tools/IdentityProbe/IdentityProbe.gsproj" "IdentityProbe"

phase verify
rm -rf "$PWD/out/publish-aot-${TARGET_RID}" "$PWD/out/publish-r2r-${TARGET_RID}"

echo "==> Staging third-party notices for selected publish forms"
notice_files=(NOTICE)
for license in docs/licenses/*; do
  if [ -f "$license" ]; then
    notice_files+=("$license")
  fi
done
for form in "${PUBLISH_FORMS[@]}"; do
  for notice in "${notice_files[@]}"; do
    destination="artifacts/bin/${TARGET_RID}/${form}/${notice}"
    mkdir -p "$(dirname "$destination")"
    cp -p "$notice" "$destination"
  done
done

echo "==> Verifying third-party notices in selected publish forms"
for form in "${PUBLISH_FORMS[@]}"; do
  for notice in "${notice_files[@]}"; do
    destination="artifacts/bin/${TARGET_RID}/${form}/${notice}"
    if [ ! -f "$destination" ]; then
      echo "ERROR: Missing third-party notice $destination" >&2
      exit 1
    fi
  done
done

if [ "$(uname -s)" = "Darwin" ]; then
  echo "==> Verifying macOS codesign status (not OS-signed)"
  published_exes=()
  for form in "${PUBLISH_FORMS[@]}"; do
    for binary in galaxy-runtime galaxy IdentityProbe; do
      published_exes+=("$bin_root/${form}/${binary}-${TARGET_RID}-${form}")
    done
  done
  for exe in "${published_exes[@]}"; do
    codesign_out="$(codesign -dv "$exe" 2>&1 || true)"
    echo "--- codesign -dv $exe ---"
    echo "$codesign_out"
    if printf '%s\n' "$codesign_out" | grep -q '^Authority='; then
      echo "ERROR: Executable $exe must not carry an OS/Developer Authority signature." >&2
      exit 1
    fi
    if [ "$TARGET_RID" = "osx-arm64" ]; then
      if ! printf '%s\n' "$codesign_out" | grep -q 'Signature=adhoc'; then
        echo "ERROR: Expected Signature=adhoc for $exe on osx-arm64." >&2
        exit 1
      fi
      if ! printf '%s\n' "$codesign_out" | grep -q 'TeamIdentifier=not set'; then
        echo "ERROR: Expected TeamIdentifier=not set for $exe on osx-arm64." >&2
        exit 1
      fi
    else
      if printf '%s\n' "$codesign_out" | grep -q 'Signature=adhoc'; then
        if ! printf '%s\n' "$codesign_out" | grep -q 'TeamIdentifier=not set'; then
          echo "ERROR: Expected TeamIdentifier=not set for $exe." >&2
          exit 1
        fi
      elif ! printf '%s\n' "$codesign_out" | grep -q 'code object is not signed at all'; then
        echo "ERROR: Expected Signature=adhoc or unsigned Mach-O for $exe on ${TARGET_RID}." >&2
        exit 1
      fi
    fi
  done
fi

verify_binary_identity() {
  local form="$1"
  local binary_name="$2"
  shift 2
  local exe="artifacts/bin/${TARGET_RID}/${form}/${binary_name}-${TARGET_RID}-${form}"
  local actual_json
  actual_json="$("$exe" "$@" | tr -d '\r\n')"
  echo "==> ${binary_name} (${form}): $actual_json"

  if command -v jq >/dev/null 2>&1; then
    if ! printf '%s\n' "$actual_json" | jq -e \
      --arg org "intergalactive" \
      --arg pkg "Galaxy" \
      --arg verPrefix "$VERSION_PREFIX" \
      --arg ver "$EFFECTIVE_VERSION" \
      --arg commit "$COMMIT_SHA" \
      --arg rid "$TARGET_RID" \
      --arg form "$form" \
      --arg runId "$CI_RUN_ID" \
      'type == "object" and
       .organizationName == $org and
       .packageName == $pkg and
       .versionPrefix == $verPrefix and
       .version == $ver and
       .commit == $commit and
       .rid == $rid and
       .buildForm == $form and
       .ciRunId == $runId' >/dev/null; then
      echo "ERROR: ${binary_name} (${form}) parsed identity mismatch!" >&2
      echo "  Actual JSON: $actual_json" >&2
      exit 1
    fi
  elif command -v python3 >/dev/null 2>&1; then
    if ! ACTUAL_JSON="$actual_json" \
      EXP_ORG="intergalactive" \
      EXP_PKG="Galaxy" \
      EXP_VER_PREFIX="$VERSION_PREFIX" \
      EXP_VER="$EFFECTIVE_VERSION" \
      EXP_COMMIT="$COMMIT_SHA" \
      EXP_RID="$TARGET_RID" \
      EXP_FORM="$form" \
      EXP_RUN_ID="$CI_RUN_ID" \
      python3 -c '
import json, os, sys
obj = json.loads(os.environ["ACTUAL_JSON"])
expected = {
    "organizationName": os.environ["EXP_ORG"],
    "packageName": os.environ["EXP_PKG"],
    "versionPrefix": os.environ["EXP_VER_PREFIX"],
    "version": os.environ["EXP_VER"],
    "commit": os.environ["EXP_COMMIT"],
    "rid": os.environ["EXP_RID"],
    "buildForm": os.environ["EXP_FORM"],
    "ciRunId": os.environ["EXP_RUN_ID"],
}
for k, v in expected.items():
    if obj.get(k) != v:
        sys.stderr.write(f"Field {k!r} mismatch: expected {v!r}, got {obj.get(k)!r}\n")
        sys.exit(1)
'; then
      echo "ERROR: ${binary_name} (${form}) parsed identity mismatch!" >&2
      echo "  Actual JSON: $actual_json" >&2
      exit 1
    fi
  else
    echo "ERROR: Neither jq nor python3 is available to parse BuildIdentity JSON." >&2
    exit 1
  fi
}

verify_wrapper_diagnostic() {
  local form="$1"
  local exe="artifacts/bin/${TARGET_RID}/${form}/galaxy-runtime-${TARGET_RID}-${form}"
  local capture="out/wrapper-smoke-${TARGET_RID}-${form}"
  local status=0
  "$exe" >"$capture.stdout" 2>"$capture.stderr" || status=$?
  if [ "$status" -ne 1 ] || [ -s "$capture.stdout" ] ||
     ! cmp -s "$capture.stderr" <(printf '%s\n' 'galaxy-runtime: --data-dir is required'); then
    echo "ERROR: galaxy-runtime (${form}) missing --data-dir smoke failed (exit $status)." >&2
    cat "$capture.stdout" "$capture.stderr" >&2
    rm -f "$capture.stdout" "$capture.stderr"
    return 1
  fi
  rm -f "$capture.stdout" "$capture.stderr"
}

if [ "$RUNNER_MODE" = "native" ]; then
  for form in "${PUBLISH_FORMS[@]}"; do
    verify_binary_identity "$form" "IdentityProbe"
    verify_binary_identity "$form" "galaxy" --build-identity
    verify_binary_identity "$form" "galaxy-runtime" --build-identity
    "artifacts/bin/${TARGET_RID}/${form}/IdentityProbe-${TARGET_RID}-${form}" --ecma-regex-smoke
  done

  echo "==> Smoke-running published galaxy-runtime and galaxy executables"
  for form in "${PUBLISH_FORMS[@]}"; do
    verify_wrapper_diagnostic "$form"
    "artifacts/bin/${TARGET_RID}/${form}/galaxy-${TARGET_RID}-${form}"
  done
  if [ "$TARGET_RID" = "linux-x64" ] && [[ " ${PUBLISH_FORMS[*]} " == *" aot "* ]]; then
    (
      echo "==> Verifying cold startup and supervisor inheritance in NativeAOT"
      smoke_root="$PWD/out/startup-environment-publish-${TARGET_RID}"
      trap 'status=$?; rm -rf -- "$smoke_root" || :; exit "$status"' EXIT
      # Keep the post-host hooks out of the shippable binary.
      dotnet publish src/galaxy-runtime/galaxy-runtime.gsproj -c Debug -r "$TARGET_RID" -nr:false --nologo \
        -p:PublishAot=true -p:GalaxyTestHooks=true -p:GalaxyBuildRid="$TARGET_RID" \
        -p:UseArtifactsOutput=true -p:ArtifactsPath="$smoke_root" -o "$smoke_root/bin-smoke"
      python3 ci/verify-startup-environment.py \
        "artifacts/bin/${TARGET_RID}/aot/galaxy-runtime-${TARGET_RID}-aot" "$smoke_root/bin-smoke/galaxy-runtime"
    )
  fi
fi

phase package
echo "==> Packaging tar.gz archives preserving Unix executable permissions"
for form in "${PUBLISH_FORMS[@]}"; do
  tar -czf "$bin_root/galaxy-${TARGET_RID}-${form}.tar.gz" -C "$bin_root/$form" .
done

echo "==> Completed ${TARGET_RID} (${RUNNER_MODE}) successfully."
phase done
