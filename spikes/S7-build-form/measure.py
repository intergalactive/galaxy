#!/usr/bin/env python3
"""Publish and benchmark the S11 sidecar in both build forms on one native RID."""

import argparse
import hashlib
import json
import os
from pathlib import Path
import platform
import re
import subprocess


ROOT = Path(__file__).resolve().parents[2]
PROJECT = "spikes/S11-sqlite-yaml/Spike.S11.SqliteYaml/Spike.S11.SqliteYaml.gsproj"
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


def inventory(directory):
    files = sorted(path for path in directory.rglob("*") if path.is_file())
    return [
        {"path": path.relative_to(directory).as_posix(), "bytes": path.stat().st_size}
        for path in files
        if path.suffix.lower() not in {".pdb", ".dbg"}
        and not any(part.endswith(".dSYM") for part in path.relative_to(directory).parts)
    ]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--rid", required=True)
    parser.add_argument("--runner-label", default="local")
    parser.add_argument("--output", type=Path, default=Path("out/p00-13-s7"))
    parser.add_argument("--reuse-aot", type=Path, help="S11 test fixture's Release publish root")
    args = parser.parse_args()
    output = args.output.resolve()
    output.mkdir(parents=True, exist_ok=True)
    work = output / "build"
    work.mkdir()  # Never mix stale publish files into a measurement.
    commit = os.environ.get("GITHUB_SHA") or subprocess.check_output(
        ["git", "rev-parse", "HEAD"], cwd=ROOT, text=True
    ).strip()
    run(["dotnet", "build", BENCH, "-c", "Release", "--nologo"], output / "bench-build.log")

    evidence = ["bench-build.log"]
    executables = {}
    for form, properties in FORMS.items():
        log = output / f"{form}-publish.log"
        publish = work / form
        if form == "aot" and args.reuse_aot:
            publish = args.reuse_aot.resolve() / "aot"
            log.write_bytes((publish.parent / log.name).read_bytes())
        else:
            run([
                "dotnet", "publish", PROJECT, "-c", "Release", "-r", args.rid, "--nologo", "-nr:false",
                f"-p:GalaxyBuildRid={args.rid}", "-p:UseArtifactsOutput=true",
                f"-p:ArtifactsPath={work / (form + '-obj')}", "-o", str(publish), *properties,
            ], log)

        executable = publish / ("Spike.S11.SqliteYaml.exe" if os.name == "nt" else "Spike.S11.SqliteYaml")
        executables[form] = executable
        files = inventory(publish)
        layout_name = f"{form}-layout.json"
        write_json(output / layout_name, {
            "commit": commit, "rid": args.rid, "form": form, "runnerLabel": args.runner_label,
            "platform": platform.platform(),
            "runUrl": os.environ.get("RUN_URL"),
            "invariantGlobalization": False,
            "entryPoint": executable.name, "entryPointBytes": executable.stat().st_size,
            "publishBytesExcludingDebugSymbols": sum(file["bytes"] for file in files),
            "files": files,
            "ilDiagnosticCodes": sorted(set(re.findall(
                r"\bIL[23][0-9]{3}\b", log.read_text(encoding="utf-8", errors="replace")
            ))),
        })
        evidence.extend([log.name, layout_name])

    for form, executable in executables.items():
        adapter = work / f"{form}-adapter.json"
        write_json(adapter, {
            "path": str(executable), "argv": ["--db", ":memory:"], "framing": "content-length",
            "probeFrame": '{"jsonrpc":"2.0","id":1,"method":"ping"}',
            "replyPredicate": '{"jsonrpc":"2.0","id":1,"result":{"pong":true}}',
            "env": {
                "DOTNET_BUNDLE_EXTRACT_BASE_DIR": str(work / "bundle-cache"),
                "DOTNET_SYSTEM_GLOBALIZATION_INVARIANT": "0",
            },
        })
        report_name = f"{form}-report.json"
        run([
            "dotnet", BENCH_DLL, "run", str(adapter), str(output / report_name),
            "--commit", commit, "--rid", args.rid, "--runner-label", args.runner_label, "--form", form,
        ], output / f"{form}-bench.log")
        evidence.extend([report_name, f"{form}-bench.log"])

    (output / "SHA256SUMS").write_text("".join(
        f"{hashlib.sha256((output / name).read_bytes()).hexdigest()}  {name}\n"
        for name in sorted(evidence)
    ), encoding="ascii", newline="\n")


if __name__ == "__main__":
    main()
