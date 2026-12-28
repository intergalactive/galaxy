from fnmatch import fnmatchcase
import json
import os
from pathlib import Path
import posixpath
import re
import subprocess
import sys
from xml.etree import ElementTree

from checkpoint_p02 import RIDS


DEFAULT_PR_RIDS = ("linux-x64", "linux-musl-arm64", "win-x64")
RID_MAP = Path(__file__).with_name("rid-change-map.json")
DOC_FILES = {"README.md", "CONTRIBUTING.md", "docs/ci-budgets.md", "docs/ci-rid-replay.md", "schema/README.md",
             "bench/README.md", "strings/README.md", "spikes/README.md"}
DOC_TREES = ("docs/adr/", "docs/checkpoints/", "docs/protocol/", "docs/runtime/",
             "docs/sdk/", "docs/verify/")
# This document ships in the SDK package.
DOC_BUILD_INPUTS = {"docs/sdk/connections.md"}
PROJECT_SUFFIXES = (".gsproj", ".csproj")
PRODUCT_PROJECT = re.compile(r"(?:src|test|bench)/Galaxy\.[A-Za-z0-9.]+/Galaxy\.[A-Za-z0-9.]+\.(?:gsproj|csproj)")
PATH_COMPONENT = re.compile(r"[A-Za-z0-9_][A-Za-z0-9_.-]*")
PINNED_VERSION = re.compile(r"(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)")


def lightweight(path):
    if not path.endswith(".md") or path in DOC_BUILD_INPUTS:
        return False
    parts = path.split("/")
    if any(part.lower() == "native" for part in parts[:-1]) or re.match(
        r"^(?:license|notice|upstream)", parts[-1], re.IGNORECASE,
    ):
        return False
    return path in DOC_FILES or path.startswith(DOC_TREES)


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


def load_rid_map(path):
    mapping = json.loads(path.read_text(encoding="utf-8"))
    if (set(mapping) != {"shadow_full", "reduced", "compile_links"} or
            not isinstance(mapping["shadow_full"], list) or
            any(not isinstance(glob, str) or not glob for glob in mapping["shadow_full"])):
        raise ValueError("Invalid RID change map")
    reduced, links = mapping["reduced"], mapping["compile_links"]
    for entries in (reduced, links):
        if (not isinstance(entries, list) or not entries or
                any(not isinstance(name, str) or
                    not all(PATH_COMPONENT.fullmatch(part) for part in name.split("/"))
                    for name in entries) or sorted(set(entries)) != entries):
            raise ValueError("Expected sorted, unique literal RID paths")
    if any(not path.startswith("src/Shared/") or not path.endswith((".gs", ".cs"))
           or path not in reduced for path in links):
        raise ValueError("Compile-link targets must be explicitly allowlisted shared sources")
    if any(path.startswith((".github/", "ci/")) and path != "ci/project-graph.json" or
           path.endswith(PROJECT_SUFFIXES) for path in reduced):
        raise ValueError("CI and project policy files cannot be in the portable allowlist")
    return mapping


def select_rids(paths, labels, requires_full=None):
    if not paths or "ci:full" in labels:
        return RIDS
    portable = set(load_rid_map(RID_MAP)["reduced"])
    product = [path for path in paths if not lightweight(path)]
    if any(path not in portable and (requires_full is None or not PRODUCT_PROJECT.fullmatch(path))
           for path in product):
        return RIDS
    if requires_full is not None and requires_full(paths):
        return RIDS
    requested = {rid for rid in RIDS if f"ci:{rid}" in labels}
    if product or requested:
        requested.update(DEFAULT_PR_RIDS)
    return tuple(rid for rid in RIDS if rid in requested)


def project_shape(path, xml, approved_links):
    xml = xml.decode("utf-8")
    if "\0" in xml or "<!DOCTYPE" in xml:
        raise ValueError("Project encoding or DTD is outside the reviewed edits")
    root = ElementTree.fromstring(xml)
    if root.tag != "Project":
        raise ValueError("Unrecognized project file")
    link_targets = {posixpath.relpath(target, posixpath.dirname(path)): target for target in approved_links}
    versions, links = [], {}
    for group_index, group in enumerate(root):
        if group.tag != "ItemGroup" or group.attrib or (group.text or "").strip():
            continue
        for item in list(group):
            attrs = item.attrib
            include = attrs.get("Include", "")
            version = item.find("Version")
            if item.tag == "PackageReference" and include and "Condition" not in attrs:
                override = item.find("VersionOverride")
                pins = [(name, attrs[name]) for name in ("Version", "VersionOverride") if name in attrs]
                if (len(pins) == 1 and version is None and override is None
                        and PINNED_VERSION.fullmatch(pin := pins[0][1])):
                    versions.append(tuple(map(int, pin.split("."))))
                    attrs[pins[0][0]] = "<reviewed-version>"
                elif (not pins and override is None and version is not None and len(item.findall("Version")) == 1
                      and not version.attrib and not len(version)
                      and PINNED_VERSION.fullmatch(version.text or "")):
                    versions.append(tuple(map(int, version.text.split("."))))
                    version.text = "<reviewed-version>"
            if (item.tag == "Compile" and len(item) == 0 and not (item.text or "").strip()
                    and not (item.tail or "").strip()
                    and (target := link_targets.get(include))):
                if attrs == {"Include": include, "Link": posixpath.basename(target)}:
                    link = (group_index, target)
                    if link in links:
                        raise ValueError("Duplicate reviewed compile link")
                    links[link] = (group, item)
    for element in root.iter():
        if (len(element) or element.tag == "ItemGroup") and not (element.text or "").strip():
            element.text = None
        if not (element.tail or "").strip():
            element.tail = None
    return root, versions, links


def project_change_is_portable(path, before, after, approved_links):
    try:
        old, old_versions, old_links = project_shape(path, before, approved_links)
        new, new_versions, new_links = project_shape(path, after, approved_links)
    except (ElementTree.ParseError, ValueError):
        return False
    for own, other in ((old_links, new_links), (new_links, old_links)):
        for key in own.keys() - other.keys():
            group, item = own[key]
            group.remove(item)
    return (ElementTree.canonicalize(ElementTree.tostring(old)) ==
            ElementTree.canonicalize(ElementTree.tostring(new))
            and len(old_versions) == len(new_versions)
            and all(a <= b for a, b in zip(old_versions, new_versions))
            and (old_versions != new_versions or old_links.keys() != new_links.keys()))


def git_requires_full(base, head, paths, *, cwd=None):
    # Inspect only entry modes and structured project metadata, never product source.
    modes = subprocess.check_output(
        ["git", "diff", "--raw", "-z", "--no-renames", base, head, "--"], cwd=cwd,
    ).split(b"\0")
    if set(map(os.fsdecode, modes[1::2])) != set(paths):
        return True
    for record in modes[:-1:2]:
        before, after, *_ = record.split()
        if before[1:] not in {b"000000", b"100644"} or after not in {b"000000", b"100644"}:
            return True
    projects = [path for path in paths if PRODUCT_PROJECT.fullmatch(path)]
    if not projects:
        return False
    approved_links = load_rid_map(RID_MAP)["compile_links"]
    for revision in (base, head):
        if not approved_links:
            break
        entries = subprocess.check_output(["git", "ls-tree", "-rz", revision, "--", *approved_links], cwd=cwd)
        regular = {os.fsdecode(name) for entry in entries.split(b"\0") if entry
                   for metadata, name in [entry.split(b"\t", 1)] if metadata.startswith(b"100644 blob ")}
        approved_links = [path for path in approved_links if path in regular]
    for path in projects:
        before, after = (subprocess.run(["git", "show", f"{revision}:{path}"], cwd=cwd, capture_output=True)
                         for revision in (base, head))
        if before.returncode or after.returncode or not project_change_is_portable(
                path, before.stdout, after.stdout, approved_links):
            return True
    return False


def pr_labels():
    event = json.loads(Path(os.environ["GITHUB_EVENT_PATH"]).read_text(encoding="utf-8"))
    labels = [label["name"] for label in event["pull_request"]["labels"]]
    if any(not isinstance(label, str) for label in labels):
        raise ValueError("Invalid PR label names")
    return labels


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
                        "ci/classify_changes.py", "ci/install-musl-sdk.sh", "ci/report_scheduled_failure.py",
                        ".github/workflows/toolchain-checks.yml", ".github/workflows/spike.yml",
                        ".github/workflows/spike-target.yml"}):
            return TOOLCHAIN_SPIKES
        match = re.match(r"spikes/(S\d+)-[^/]+/", path)
        if match and match[1] in TOOLCHAIN_SPIKES:
            spikes.add(match[1])
        if path.startswith(S7_INPUTS) and path != "spikes/S7-build-form/VERDICT.md":
            spikes.add("S11")
    return [spike for spike in TOOLCHAIN_SPIKES if spike in spikes]


def decode_diff(diff):
    if not diff.endswith(b"\0") or b"" in (entries := diff[:-1].split(b"\0")):
        raise ValueError("Empty or incomplete diff; running full CI")
    return [os.fsdecode(path) for path in entries]


def main():
    if sys.argv[1:] == ["--schema-paths"]:
        print(str(any(map(schema_path, os.fsdecode(sys.stdin.buffer.read()).split("\0")))).lower())
        return
    base, head = os.environ["BASE_SHA"], os.environ["HEAD_SHA"]
    if not all(re.fullmatch(r"[0-9a-f]{40}", sha) for sha in (base, head)):
        raise ValueError("Missing or invalid commit; running full CI")
    if sys.argv[1:] == ["--pr-plan"]:
        merge_base = os.environ["MERGE_BASE"]
        if not re.fullmatch(r"[0-9a-f]{40}", merge_base):
            raise ValueError("Invalid merge base; running full CI")
        paths = decode_diff(sys.stdin.buffer.read())
        selected = select_rids(paths, pr_labels(), lambda candidates: git_requires_full(merge_base, head, candidates))
        _, publishing, wire = classify(paths)
        outputs = {
            "plan_base_sha": base, "selected_rids": selected, "docs_only": not selected,
            "run_publish": publishing, "run_wire": wire,
        }
    else:
        is_pr = os.environ["GITHUB_EVENT_NAME"] == "pull_request"
        toolchain = sys.argv[1:] == ["--toolchain"]
        if is_pr and not toolchain:
            raise ValueError("PR product selection requires a base-revision plan")
        if is_pr:
            base = subprocess.check_output(["git", "merge-base", base, head], text=True).strip()
        paths = decode_diff(subprocess.check_output([
            "git", "diff", "--name-only", "-z", "--no-renames", base, head, "--",
        ]))
        if toolchain:
            outputs = {"spikes": toolchain_spikes(paths)}
        else:
            _, _, wire = classify(paths)
            outputs = {"run_wire": wire}
    with open(os.environ["GITHUB_OUTPUT"], "a") as output:
        output.write("".join(
            f"{key}={value if isinstance(value, str) else json.dumps(value)}\n"
            for key, value in outputs.items()
        ))


if __name__ == "__main__":
    main()
