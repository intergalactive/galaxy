from fnmatch import fnmatchcase
import json
import os
from pathlib import Path
import re
import subprocess
import sys

from checkpoint_p02 import RIDS


DEFAULT_PR_RIDS = ("linux-x64", "linux-musl-arm64", "win-x64")
P01_RIDS = ("linux-x64", "osx-arm64", "win-x64")
RID_MAP = Path(__file__).with_name("rid-change-map.json")
OS_NAME = re.compile(r"windows|macos|linux|osx", re.IGNORECASE)
PLATFORM_SOURCE = (
    r"TestOs\.|os-gated:|OsFact|OsTheory|OperatingSystem\.Is|RuntimeInformation\.IsOSPlatform|"
    r"DllImport|LibraryImport|NativeLibrary|System\.IO\.|System\.Net\.Sockets|"
    r"System\.Net\.Security|System\.Diagnostics\.Process|FileStream|UnixFileMode|"
    r"(^|[^a-zA-Z0-9_])(File|Directory|Path|Process|Socket|SslStream)\."
)


def lightweight(path):
    if path in {
        "ci/runners.md",
        ".github/pull_request_template.md",
        "test/Fixtures/Architecture/missing-r3.md",
    }:
        return False
    if re.fullmatch(r"license[^/]*\.md", path, re.IGNORECASE):
        return False
    return path.startswith("docs/") or path.endswith(".md")


def publish(path):
    return (path.startswith(("ci/", "src/", "tools/IdentityProbe/",
                             "test/Fixtures/ConnectionTokenProbe/"))
            or path in {"Directory.Packages.props", "version.props", "global.json",
                        "Galaxy.slnx", ".github/workflows/ci.yml", ".github/workflows/ci-target.yml"}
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


def matching(path, patterns, recursive=False):
    return any((recursive or path.count("/") == pattern.count("/")) and fnmatchcase(path, pattern)
               for pattern in patterns)


def select_rids(paths, labels, platform_source=lambda _: False):
    mapping = json.loads(RID_MAP.read_text(encoding="utf-8"))
    if (set(mapping) != {"full", "reduced"} or
            any(not isinstance(globs, list) or not globs or
                any(not isinstance(glob, str) or not glob for glob in globs)
                for globs in mapping.values())):
        raise ValueError("Invalid RID change map")
    if not paths or "ci:full" in labels:
        return RIDS
    reduced = []
    for path in paths:
        if matching(path, mapping["full"], recursive=True):
            return RIDS
        if lightweight(path):
            continue
        if OS_NAME.search(path) or not matching(path, mapping["reduced"]):
            return RIDS
        reduced.append(path)
    if reduced and platform_source(reduced):
        return RIDS
    requested = {rid for rid in RIDS if f"ci:{rid}" in labels}
    if reduced or requested:
        requested.update(DEFAULT_PR_RIDS)
    return tuple(rid for rid in RIDS if rid in requested)


def git_platform_source(base, head, paths):
    # Inspect the old and new blobs, including deleted tags and rename sources.
    result = subprocess.run(
        ["git", "--literal-pathspecs", "grep", "-q", "-I", "-i", "-E",
         PLATFORM_SOURCE, base, head, "--", *paths],
        check=False,
    )
    if result.returncode not in (0, 1):
        result.check_returncode()
    return result.returncode == 0


def pr_labels():
    event = json.loads(Path(os.environ["GITHUB_EVENT_PATH"]).read_text(encoding="utf-8"))
    labels = [label["name"] for label in event["pull_request"]["labels"]]
    if any(not isinstance(label, str) for label in labels):
        raise ValueError("Invalid PR label names")
    return labels


def expected_rids(event_name, selected_json):
    if event_name != "pull_request" or not selected_json:
        return RIDS
    selected = json.loads(selected_json)
    if (not isinstance(selected, list) or any(rid not in RIDS for rid in selected)
            or list(dict.fromkeys(selected)) != selected):
        raise ValueError("Invalid selected RIDs")
    if selected and not set(DEFAULT_PR_RIDS).issubset(selected):
        raise ValueError("Selected RIDs omit a default PR leg")
    return tuple(selected)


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
    if sys.argv[1:] in (["--expected-rids"], ["--absent-os"]):
        rids = expected_rids(os.environ["GITHUB_EVENT_NAME"], os.environ["SELECTED_RIDS"])
        if sys.argv[1:] == ["--expected-rids"]:
            print(*rids)
        else:
            print(*(os for os, prefix in (("linux", "linux-"), ("macos", "osx-"), ("windows", "win-"))
                    if not any(rid.startswith(prefix) for rid in rids)))
        return
    if sys.argv[1:] == ["--schema-paths"]:
        print(str(any(map(schema_path, os.fsdecode(sys.stdin.buffer.read()).split("\0")))).lower())
        return
    base, head = os.environ["BASE_SHA"], os.environ["HEAD_SHA"]
    if not all(re.fullmatch(r"[0-9a-f]{40}", sha) for sha in (base, head)):
        raise ValueError("Missing or invalid commit; running full CI")
    is_pr = os.environ["GITHUB_EVENT_NAME"] == "pull_request"
    if is_pr:
        base = subprocess.check_output(["git", "merge-base", base, head], text=True).strip()
    # Count both sides of renames. NUL framing preserves even newlines in paths.
    diff = subprocess.check_output([
        "git", "diff", "--name-only", "-z", "--no-renames",
        base, head, "--",
    ])
    if not diff.endswith(b"\0"):
        raise ValueError("Empty or incomplete diff; running full CI")
    paths = [os.fsdecode(p) for p in diff[:-1].split(b"\0")]
    if sys.argv[1:] == ["--toolchain"]:
        outputs = {"spikes": toolchain_spikes(paths)}
    else:
        product, publishing, wire = classify(paths)
        outputs = {"run_publish": publishing, "run_wire": wire}
        if is_pr:
            selected = select_rids(paths, pr_labels(), lambda candidates: git_platform_source(base, head, candidates))
            outputs["selected_rids"] = selected
            product = bool(selected)
        outputs["run_product_matrix"] = product
    with open(os.environ["GITHUB_OUTPUT"], "a") as output:
        output.write("".join(f"{key}={json.dumps(value)}\n" for key, value in outputs.items()))


if __name__ == "__main__":
    main()
