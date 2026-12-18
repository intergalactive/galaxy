#!/usr/bin/env bash
# Compile-only check for the spike projects that reference product code.
# Spike verdicts depend on the toolchain, so their workflows run only on spike
# or toolchain changes (ADR-0042). This build catches a product change that
# breaks a spike's compile, without running the spike matrices.
set -euo pipefail

OUT_DIR="artifacts/spike-build"
SLNX="$OUT_DIR/spikes.slnx"
mkdir -p "$OUT_DIR"

mapfile -t projects < <(find spikes -name '*.gsproj' ! -name '*.Tests.gsproj' ! -path '*/Fixtures/*' | LC_ALL=C sort)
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
dotnet build "$SLNX" -c Release -nologo -v minimal
