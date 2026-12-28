#!/usr/bin/env bash
set -euo pipefail

if [[ "${GITHUB_ACTIONS:-}" == true ]]; then
  cutoff="${STARTUP_PROBE_CUTOFF:-0}"
  if [[ ! "$cutoff" =~ ^[0-9]+$ ]] || (( $(date +%s) >= cutoff )); then
    echo "Skipping the advisory startup probe to preserve the product job deadline."
    exit 0
  fi
fi

runtime=src/galaxy-runtime/bin/Release/net11.0/galaxy-runtime
if [[ "${RUNNER_OS:-}" == Windows ]]; then runtime+=.exe; fi

mkdir -p artifacts/startup
dotnet run --project bench/Galaxy.Bench/Galaxy.Bench.gsproj -c Release --no-build -- \
  startup "$runtime" artifacts/startup/report.json --rid "$1" --runner-label "$2" --warmup 1 --n 3 --diff true --request-build true --image-stage true --size-recovery true
dotnet bench/Galaxy.Bench/bin/Release/net11.0/galaxy-bench.dll \
  compare-startup artifacts/startup/report.json bench/baselines bench/tolerances.json \
  --mode report --summary artifacts/startup/summary.md
