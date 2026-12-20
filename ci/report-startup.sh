#!/usr/bin/env bash
set -euo pipefail

runtime=src/galaxy-runtime/bin/Release/net11.0/galaxy-runtime
if [[ "${RUNNER_OS:-}" == Windows ]]; then runtime+=.exe; fi

mkdir -p artifacts/startup
dotnet run --project bench/Galaxy.Bench/Galaxy.Bench.gsproj -c Release --no-build -- \
  startup "$runtime" artifacts/startup/report.json --rid "$1" --runner-label "$2" --warmup 1 --n 3
dotnet bench/Galaxy.Bench/bin/Release/net11.0/galaxy-bench.dll \
  compare-startup artifacts/startup/report.json bench/baselines bench/tolerances.json \
  --mode report --summary artifacts/startup/summary.md
