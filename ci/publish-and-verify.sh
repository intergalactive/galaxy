#!/usr/bin/env bash
set -euo pipefail

: "${TARGET_RID:?TARGET_RID is required}"
RUNNER_MODE="${RUNNER_MODE:-native}"
CI_RUN_ID="${CI_RUN_ID:-${GITHUB_RUN_ID:-local}}"
EXPECTED_SHA="${EXPECTED_SHA:-${GITHUB_SHA:-}}"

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

echo "==> Target RID: $TARGET_RID | Mode: $RUNNER_MODE | Version: $VERSION_PREFIX | Commit: $COMMIT_SHA | CI Run: $CI_RUN_ID"

mkdir -p "artifacts/bin/${TARGET_RID}/aot" "artifacts/bin/${TARGET_RID}/r2r"

if [ "$RUNNER_MODE" = "native" ]; then
  echo "==> Building Galaxy.slnx (Release)"
  dotnet build Galaxy.slnx -c Release \
    -p:GalaxyGitCommit="$COMMIT_SHA" \
    -p:GalaxyCiRunId="$CI_RUN_ID" \
    --nologo

  echo "==> Running dotnet test Galaxy.slnx (Release)"
  rm -rf test/*/TestResults
  dotnet test Galaxy.slnx -c Release --no-build \
    --logger "trx;LogFileName=results-${TARGET_RID}.trx" \
    --nologo

  mkdir -p "artifacts/trx/${TARGET_RID}"
  trx_count=0
  for trx in test/*/TestResults/*.trx; do
    if [ -f "$trx" ]; then
      proj_name="$(basename "$(dirname "$(dirname "$trx")")")"
      cp "$trx" "artifacts/trx/${TARGET_RID}/${proj_name}-results-${TARGET_RID}.trx"
      trx_count=$((trx_count + 1))
    fi
  done
  if [ "$trx_count" -eq 0 ]; then
    echo "ERROR: No TRX files were produced on native leg $TARGET_RID." >&2
    exit 1
  fi
  echo "==> Collected $trx_count TRX file(s) into artifacts/trx/${TARGET_RID}"
fi

publish_one() {
  local project_path="$1"
  local project_dir_name="$2"
  local assembly_name="$3"

  local aot_root="$PWD/out/publish-aot-${TARGET_RID}"
  local r2r_root="$PWD/out/publish-r2r-${TARGET_RID}"

  echo "==> Publishing ${assembly_name} (${TARGET_RID}, aot)"
  dotnet publish "$project_path" -c Release -r "$TARGET_RID" \
    -p:PublishAot=true \
    -p:GalaxyBuildRid="$TARGET_RID" \
    -p:GalaxyGitCommit="$COMMIT_SHA" \
    -p:GalaxyCiRunId="$CI_RUN_ID" \
    -p:UseArtifactsOutput=true \
    -p:ArtifactsPath="$aot_root" \
    --nologo

  local aot_src="${aot_root}/publish/${project_dir_name}/release_${TARGET_RID}/${assembly_name}"
  local aot_dst="artifacts/bin/${TARGET_RID}/aot/${assembly_name}-${TARGET_RID}-aot"
  if [ ! -f "$aot_src" ]; then
    echo "ERROR: Expected NativeAOT executable at $aot_src" >&2
    exit 1
  fi
  cp -p "$aot_src" "$aot_dst"
  chmod +x "$aot_dst"

  echo "==> Publishing ${assembly_name} (${TARGET_RID}, r2r)"
  dotnet publish "$project_path" -c Release -r "$TARGET_RID" \
    --self-contained true \
    -p:PublishReadyToRun=true \
    -p:PublishSingleFile=true \
    -p:IncludeNativeLibrariesForSelfExtract=true \
    -p:EnableCompressionInSingleFile=true \
    -p:GalaxyBuildRid="$TARGET_RID" \
    -p:GalaxyGitCommit="$COMMIT_SHA" \
    -p:GalaxyCiRunId="$CI_RUN_ID" \
    -p:UseArtifactsOutput=true \
    -p:ArtifactsPath="$r2r_root" \
    --nologo

  local r2r_src="${r2r_root}/publish/${project_dir_name}/release_${TARGET_RID}/${assembly_name}"
  local r2r_dst="artifacts/bin/${TARGET_RID}/r2r/${assembly_name}-${TARGET_RID}-r2r"
  if [ ! -f "$r2r_src" ]; then
    echo "ERROR: Expected ReadyToRun executable at $r2r_src" >&2
    exit 1
  fi
  cp -p "$r2r_src" "$r2r_dst"
  chmod +x "$r2r_dst"
}

publish_one "src/galaxy-runtime/galaxy-runtime.gsproj" "galaxy-runtime" "galaxy-runtime"
publish_one "src/Galaxy.Cli/Galaxy.Cli.gsproj" "Galaxy.Cli" "galaxy"
publish_one "tools/IdentityProbe/IdentityProbe.gsproj" "IdentityProbe" "IdentityProbe"

rm -rf "$PWD/out/publish-aot-${TARGET_RID}" "$PWD/out/publish-r2r-${TARGET_RID}"

if [ "$(uname -s)" = "Darwin" ]; then
  echo "==> Verifying ad-hoc macOS codesign status (unsigned executables)"
  for exe in \
    "artifacts/bin/${TARGET_RID}/aot/galaxy-runtime-${TARGET_RID}-aot" \
    "artifacts/bin/${TARGET_RID}/aot/galaxy-${TARGET_RID}-aot" \
    "artifacts/bin/${TARGET_RID}/aot/IdentityProbe-${TARGET_RID}-aot" \
    "artifacts/bin/${TARGET_RID}/r2r/galaxy-runtime-${TARGET_RID}-r2r" \
    "artifacts/bin/${TARGET_RID}/r2r/galaxy-${TARGET_RID}-r2r" \
    "artifacts/bin/${TARGET_RID}/r2r/IdentityProbe-${TARGET_RID}-r2r"; do
    codesign_out="$(codesign -dv "$exe" 2>&1 || true)"
    echo "--- codesign -dv $exe ---"
    echo "$codesign_out"
    if ! printf '%s\n' "$codesign_out" | grep -q 'Signature=adhoc'; then
      echo "ERROR: Expected Signature=adhoc for $exe" >&2
      exit 1
    fi
  done
fi

verify_identity_probe() {
  local form="$1"
  local exe="artifacts/bin/${TARGET_RID}/${form}/IdentityProbe-${TARGET_RID}-${form}"
  local expected_json="{\"organizationName\":\"intergalactive\",\"packageName\":\"Galaxy\",\"versionPrefix\":\"${VERSION_PREFIX}\",\"version\":\"${VERSION_PREFIX}\",\"commit\":\"${COMMIT_SHA}\",\"rid\":\"${TARGET_RID}\",\"buildForm\":\"${form}\",\"ciRunId\":\"${CI_RUN_ID}\"}"
  local actual_json
  actual_json="$("$exe" | tr -d '\r\n')"
  echo "==> IdentityProbe (${form}): $actual_json"
  if [ "$actual_json" != "$expected_json" ]; then
    echo "ERROR: IdentityProbe (${form}) mismatch!" >&2
    echo "  Expected: $expected_json" >&2
    echo "  Actual:   $actual_json" >&2
    exit 1
  fi
}

if [ "$RUNNER_MODE" = "native" ]; then
  verify_identity_probe "aot"
  verify_identity_probe "r2r"

  echo "==> Smoke-running published galaxy-runtime and galaxy executables"
  "artifacts/bin/${TARGET_RID}/aot/galaxy-runtime-${TARGET_RID}-aot"
  "artifacts/bin/${TARGET_RID}/aot/galaxy-${TARGET_RID}-aot"
  "artifacts/bin/${TARGET_RID}/r2r/galaxy-runtime-${TARGET_RID}-r2r"
  "artifacts/bin/${TARGET_RID}/r2r/galaxy-${TARGET_RID}-r2r"
fi

echo "==> Completed ${TARGET_RID} (${RUNNER_MODE}) successfully."
