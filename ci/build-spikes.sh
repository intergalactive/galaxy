#!/usr/bin/env bash
# Compile-only check for the spike projects, including their tests, which
# reference product code and shared test helpers. Spike verdicts depend on the
# toolchain, so their checks run on relevant PRs, weekly, or by dispatch
# (ADR-0054). This build catches a product or shared-helper change that breaks
# a spike's compile, without running the spike matrices.
# GalaxySpikeCompileOnly skips post-build publishing steps in spike projects.
set -euo pipefail

OUT_DIR="artifacts/spike-build"
SLNX="$OUT_DIR/spikes.slnx"
mkdir -p "$OUT_DIR"

mapfile -t projects < <(find spikes -name '*.gsproj' ! -path '*/Fixtures/*' | LC_ALL=C sort)
if [ "${#projects[@]}" -eq 0 ]; then
  echo "No spike projects found; nothing to build."
  exit 0
fi

{
  echo '<Solution>'
  for p in "${projects[@]}"; do
    echo "  <Project Path=\"../../$p\" Type=\"C#\" />"
  done
  echo '</Solution>'
} > "$SLNX"

echo "Building ${#projects[@]} spike projects:"
printf '  %s\n' "${projects[@]}"
dotnet build "$SLNX" -c Release -nologo -v minimal -nr:false -p:GalaxySpikeCompileOnly=true
