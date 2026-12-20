import json
import os
import re
import subprocess
import sys


def lightweight(path):
    if path in {
        "ci/runners.md",
        ".github/pull_request_template.md",
        "test/Fixtures/Architecture/missing-r3.md",
    }:
        return False
    if re.fullmatch(r"license[^/]*\.md", path, re.IGNORECASE):
        return False
    return (
        path.startswith(("spikes/", "docs/")) or path.endswith(".md")
        or path == ".github/workflows/toolchain-checks.yml"
    )


def publish(path):
    return (path.startswith(("ci/", "src/", "tools/IdentityProbe/",
                             "test/Fixtures/ConnectionTokenProbe/"))
            or path in {"Directory.Packages.props", "version.props", "global.json",
                        "Galaxy.slnx", ".github/workflows/ci.yml"}
            or re.fullmatch(r"Directory\.Build\.[^/]*", path))


def classify(paths):
    wire = any(not lightweight(path) and (
        path.startswith(("schema/", "conformance/")) or re.match(r"src/Galaxy\.Sdk[^/]*/", path)
    ) for path in paths)
    return (
        not all(map(lightweight, paths)),
        any(map(publish, paths)),
        wire,
    )


def schema_path(path):
    return (path.startswith(("schema/", "schemas/", "tools/Galaxy.SchemaGen/",
                             "tools/Galaxy.SettingsGen/", "src/Galaxy.Contracts/Generated/"))
            or re.fullmatch(r"src/Galaxy\.Base/Configuration/Settings[^/]*\.gs", path) is not None
            or path in {"src/Galaxy.Base/Galaxy.Base.gsproj", "src/Galaxy.Base.Strings/SettingsStrings.gs",
                        "src/Galaxy.Base.Strings/Galaxy.Base.Strings.gsproj",
                        ".gitattributes", ".github/workflows/ci.yml",
                        ".github/workflows/schema-recheck.yml", "Directory.Build.props",
                        "Directory.Build.targets", "Directory.Packages.props", "global.json"})


TOOLCHAIN_SPIKES = ("S3", "S4", "S5", "S6", "S8", "S9", "S10", "S11")
S7_INPUTS = ("spikes/S7-build-form/", "spikes/S8-tree-sitter/Spike.S8.TreeSitter/",
             "spikes/S9-quickjs/native/", "spikes/S9-quickjs/Spike.S9.QuickJs/",
             "spikes/S10-kestrel-ws/Spike.S10.KestrelWs/", "bench/Galaxy.Bench/")


def toolchain_spikes(paths):
    spikes = set()
    for path in paths:
        if (path.startswith(("Directory.Build.", "tools/Galaxy.SpikeCheck/"))
            or path in {"global.json", "Directory.Packages.props", "version.props", "ci/runners.md",
                        "ci/classify_changes.py", "ci/report_scheduled_failure.py",
                        ".github/workflows/toolchain-checks.yml", ".github/workflows/spike.yml",
                        ".github/workflows/spike-target.yml"}):
            return TOOLCHAIN_SPIKES
        match = re.match(r"spikes/(S\d+)-[^/]+/", path)
        if match and match[1] in TOOLCHAIN_SPIKES:
            spikes.add(match[1])
        if path.startswith(S7_INPUTS) and path != "spikes/S7-build-form/VERDICT.md":
            spikes.add("S11")
    return [spike for spike in TOOLCHAIN_SPIKES if spike in spikes]


def main():
    if sys.argv[1:] == ["--schema-paths"]:
        print(str(any(map(schema_path, os.fsdecode(sys.stdin.buffer.read()).split("\0")))).lower())
        return
    base, head = os.environ["BASE_SHA"], os.environ["HEAD_SHA"]
    if not all(re.fullmatch(r"[0-9a-f]{40}", sha) for sha in (base, head)):
        raise ValueError("Missing or invalid commit; running full CI")
    # Count both sides of renames. NUL framing preserves even newlines in paths.
    diff = subprocess.check_output([
        "git", "diff", "--name-only", "-z", "--no-renames",
        f"{base}...{head}" if os.environ["GITHUB_EVENT_NAME"] == "pull_request" else f"{base}..{head}",
        "--",
    ])
    if not diff.endswith(b"\0"):
        raise ValueError("Empty or incomplete diff; running full CI")
    paths = [os.fsdecode(p) for p in diff[:-1].split(b"\0")]
    with open(os.environ["GITHUB_OUTPUT"], "a") as output:
        if sys.argv[1:] == ["--toolchain"]:
            print(f"spikes={json.dumps(toolchain_spikes(paths))}", file=output)
            return
        for key, value in zip(("run_product_matrix", "run_publish", "run_wire"), classify(paths)):
            print(f"{key}={str(value).lower()}", file=output)


if __name__ == "__main__":
    main()
