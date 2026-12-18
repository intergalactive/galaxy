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


def prepare_output(output):
    output.mkdir(parents=True, exist_ok=True)
    if any(output.iterdir()):
        raise ValueError(f"S7 evidence directory must be empty: {output}")
    work = output / "build"
    work.mkdir()  # Claim the directory before writing evidence.
    return work


def verify_aot_manifest(publish_root, executable, commit, rid):
    content = (publish_root / "aot-manifest.json").read_bytes()
    manifest = json.loads(content)
    if not isinstance(manifest, dict):
        raise ValueError("Invalid NativeAOT publish manifest: expected an object")
    for field, expected in {"commit": commit, "rid": rid, "form": "aot"}.items():
        if manifest.get(field) != expected:
            raise ValueError(f"NativeAOT publish manifest {field} does not match this run")
    recorded = manifest.get("files")
    if not isinstance(recorded, list) or any(
        not isinstance(file, dict) or not isinstance(file.get("path"), str) for file in recorded
    ):
        raise ValueError("Invalid NativeAOT publish manifest: expected a file inventory")
    current = inventory(executable.parent, include_debug=True)
    if sorted(recorded, key=lambda file: file["path"]) != sorted(current, key=lambda file: file["path"]):
        raise ValueError("NativeAOT publish manifest file inventory does not match the publish directory")
    executable_entry = next((file for file in current if file["path"] == executable.name), None)
    if executable_entry is None or manifest.get("executableSha256") != executable_entry["sha256"]:
        raise ValueError("NativeAOT publish manifest executableSha256 does not match the executable")
    return content


def publish_completion(output, completion, evidence):
    payload = (json.dumps(completion, indent=2) + "\n").encode("utf-8")
    digests = {name: hashlib.sha256((output / name).read_bytes()).hexdigest() for name in evidence}
    digests["completion.json"] = hashlib.sha256(payload).hexdigest()
    (output / "SHA256SUMS").write_text("".join(
        f"{digest}  {name}\n" for name, digest in sorted(digests.items())
    ), encoding="ascii", newline="\n")

    pending = output / "build" / "completion.pending"
    pending.write_bytes(payload)
    pending.replace(output / "completion.json")


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--rid", required=True)
    parser.add_argument("--runner-label", default="local")
    parser.add_argument("--output", type=Path, default=Path("out/p00-13-s7"))
    parser.add_argument("--reuse-aot", type=Path, help="S11 fixture's composed Release publish root")
    args = parser.parse_args(argv)
    output = args.output.resolve()
    work = prepare_output(output)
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
        exe_name = "Spike.S7.Combined.exe" if os.name == "nt" else "Spike.S7.Combined"
        try:
            if form == "aot" and args.reuse_aot:
                stage = "provenance"
                publish_root = args.reuse_aot.resolve()
                publish = publish_root / "aot"
                manifest = verify_aot_manifest(publish_root, publish / exe_name, commit, args.rid)
                (output / "aot-manifest.json").write_bytes(manifest)
                evidence.append("aot-manifest.json")
                log.write_bytes((publish_root / log.name).read_bytes())
            else:
                run([
                    "dotnet", "publish", PROJECT, "-c", "Release", "-r", args.rid, "--nologo", "-nr:false",
                    f"-p:GalaxyBuildRid={args.rid}", "-p:UseArtifactsOutput=true",
                    f"-p:S9NativeArtifactsPath={quickjs}",
                    f"-p:ArtifactsPath={work / (form + '-obj')}", "-o", str(publish), *properties,
                ], log)

            executable = publish / exe_name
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

    publish_completion(output, {
        "commit": commit, "rid": args.rid,
        "verifiedCombinedBytes": sizes,
        "runUrl": os.environ.get("RUN_URL"),
    }, evidence)


if __name__ == "__main__":
    main()
