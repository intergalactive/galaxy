#!/usr/bin/env python3
"""Publish the S7 composition and benchmark its S11 stdio mode on one RID."""

import argparse
import hashlib
import json
import os
from pathlib import Path
import platform
import re
import subprocess

from package_assets import inventory, smoke, verify_layout

ROOT = Path(__file__).resolve().parents[2]
PROJECT = "spikes/S7-build-form/Spike.S7.Combined/Spike.S7.Combined.gsproj"
BENCH = "bench/Galaxy.Bench/Galaxy.Bench.gsproj"
BENCH_DLL = "bench/Galaxy.Bench/bin/Release/net11.0/galaxy-bench.dll"
FORMS = {
    "aot": ["-p:PublishAot=true", "-p:TrimMode=full"],
    "r2r": [
        "--self-contained", "true", "-p:PublishReadyToRun=true", "-p:PublishSingleFile=true",
        "-p:IncludeNativeLibrariesForSelfExtract=true", "-p:EnableCompressionInSingleFile=true",
    ],
}


def run(command, log=None):
    kwargs = {"cwd": ROOT, "check": True}
    if log is None:
        subprocess.run(command, **kwargs)
    else:
        with log.open("wb") as stream:
            try:
                subprocess.run(command, stdout=stream, stderr=subprocess.STDOUT, **kwargs)
            except subprocess.CalledProcessError:
                print(log.read_text(encoding="utf-8", errors="replace"), flush=True)
                raise


def write_json(path, data):
    path.write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--rid", required=True)
    parser.add_argument("--runner-label", default="local")
    parser.add_argument("--output", type=Path, default=Path("out/p00-13-s7"))
    parser.add_argument("--reuse-aot", type=Path, help="S11 fixture's composed Release publish root")
    args = parser.parse_args()
    output = args.output.resolve()
    output.mkdir(parents=True, exist_ok=True)
    work = output / "build"
    work.mkdir()  # Never mix stale publish files into a measurement.
    quickjs = (args.reuse_aot.resolve() if args.reuse_aot else work) / "s9-native"
    commit = os.environ.get("GITHUB_SHA") or subprocess.check_output(
        ["git", "rev-parse", "HEAD"], cwd=ROOT, text=True
    ).strip()
    run(["dotnet", "build", BENCH, "-c", "Release", "--nologo"], output / "bench-build.log")

    evidence = ["bench-build.log"]
    executables = {}
    sizes = {}
    target_env = {
        "DOTNET_BUNDLE_EXTRACT_BASE_DIR": str(work / "bundle-cache"),
        "DOTNET_SYSTEM_GLOBALIZATION_INVARIANT": "0",
    }
    for form, properties in FORMS.items():
        log = output / f"{form}-publish.log"
        publish = work / form
        layout_name = f"{form}-layout.json"
        stage = "publish"
        try:
            if form == "aot" and args.reuse_aot:
                publish = args.reuse_aot.resolve() / "aot"
                log.write_bytes((publish.parent / log.name).read_bytes())
            else:
                run([
                    "dotnet", "publish", PROJECT, "-c", "Release", "-r", args.rid, "--nologo", "-nr:false",
                    f"-p:GalaxyBuildRid={args.rid}", "-p:UseArtifactsOutput=true",
                    f"-p:S9NativeArtifactsPath={quickjs}",
                    f"-p:ArtifactsPath={work / (form + '-obj')}", "-o", str(publish), *properties,
                ], log)

            executable = publish / ("Spike.S7.Combined.exe" if os.name == "nt" else "Spike.S7.Combined")
            stage = "asset smoke"
            checks = smoke(executable, os.environ | target_env | {
                "DOTNET_BUNDLE_EXTRACT_BASE_DIR": str(work / "smoke-cache"),
            })
            stage = "inventory"
            files = inventory(publish)
            layout = {
                "commit": commit, "rid": args.rid, "form": form, "runnerLabel": args.runner_label,
                "platform": platform.platform(),
                "runUrl": os.environ.get("RUN_URL"),
                "invariantGlobalization": False,
                "entryPoint": executable.name, "entryPointBytes": executable.stat().st_size,
                "publishBytesExcludingDebugSymbols": sum(file["bytes"] for file in files),
                "files": files, "checks": checks,
                "ilDiagnosticCodes": sorted(set(re.findall(
                    r"\bIL[23][0-9]{3}\b", log.read_text(encoding="utf-8", errors="replace")
                ))),
            }
            verify_layout(publish, args.rid, form, layout)
            write_json(output / layout_name, layout)
            sizes[form] = layout["publishBytesExcludingDebugSymbols"]
        except (OSError, ValueError, subprocess.SubprocessError) as err:
            write_json(output / f"{form}-gap.json", {
                "commit": commit, "rid": args.rid, "form": form, "stage": stage, "reason": str(err),
            })
            raise
        executables[form] = executable
        evidence.extend([log.name, layout_name])

    for form, executable in executables.items():
        adapter = work / f"{form}-adapter.json"
        write_json(adapter, {
            "path": str(executable), "argv": ["--db", ":memory:"], "framing": "content-length",
            "probeFrame": '{"jsonrpc":"2.0","id":1,"method":"ping"}',
            "replyPredicate": '{"jsonrpc":"2.0","id":1,"result":{"pong":true}}',
            "env": target_env,
        })
        report_name = f"{form}-report.json"
        run([
            "dotnet", BENCH_DLL, "run", str(adapter), str(output / report_name),
            "--commit", commit, "--rid", args.rid, "--runner-label", args.runner_label, "--form", form,
        ], output / f"{form}-bench.log")
        evidence.extend([report_name, f"{form}-bench.log"])

    write_json(output / "completion.json", {
        "commit": commit, "rid": args.rid,
        "verifiedCombinedBytes": sizes,
        "runUrl": os.environ.get("RUN_URL"),
    })
    evidence.append("completion.json")
    (output / "SHA256SUMS").write_text("".join(
        f"{hashlib.sha256((output / name).read_bytes()).hexdigest()}  {name}\n"
        for name in sorted(evidence)
    ), encoding="ascii", newline="\n")


if __name__ == "__main__":
    main()
