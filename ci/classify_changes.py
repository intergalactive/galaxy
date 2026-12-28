from fnmatch import fnmatchcase
from io import BytesIO
import json
import os
from pathlib import Path
import posixpath
import re
import subprocess
import sys
from xml.etree import ElementTree

from audit_rid_platform import SOURCE_SUFFIXES, findings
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
DATA_SUFFIXES = {".md", ".json", ".jsonl", ".txt", ".yaml", ".yml", ".sse"}
LINK_PATH = re.compile(r"(?:[A-Za-z0-9_][A-Za-z0-9_.-]*/)*[A-Za-z0-9_][A-Za-z0-9_.-]*")
FULL_DIRECTORIES = {"native", "packaging", "package", "runtimes", "rid-assets", *RIDS}
ADVISORY_GRAPH = "ci/project-graph.json"
MAX_AUDIT_BYTES = 16 * 1024 * 1024
PINNED_VERSION = re.compile(
    r"[0-9]+(?:\.[0-9]+){2,3}(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?"
    r"(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?"
)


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
    if (not isinstance(mapping, dict) or set(mapping) != {"shadow_full", "full_paths"} or
            any(not isinstance(globs, list) or not globs or
                any(not isinstance(glob, str) or not glob for glob in globs) for globs in mapping.values())):
        raise ValueError("Invalid RID change map")
    return mapping


def path_requires_full(path, full_paths):
    if path == ADVISORY_GRAPH:
        return False
    directories = path.lower().split("/")[:-1]
    return (any(part in FULL_DIRECTORIES for part in directories)
            or matching(path, full_paths, recursive=True)
            or Path(path).suffix not in SOURCE_SUFFIXES | DATA_SUFFIXES | set(PROJECT_SUFFIXES))


def select_rids(paths, labels, requires_full=None):
    if not paths or "ci:full" in labels:
        return RIDS
    full_paths = load_rid_map(RID_MAP)["full_paths"]
    product = [path for path in paths if not lightweight(path)]
    if any(path_requires_full(path, full_paths) or
           (requires_full is None and path.endswith(PROJECT_SUFFIXES)) for path in paths):
        return RIDS
    if requires_full is not None and requires_full(paths):
        return RIDS
    requested = {rid for rid in RIDS if f"ci:{rid}" in labels}
    if product or requested:
        requested.update(DEFAULT_PR_RIDS)
    return tuple(rid for rid in RIDS if rid in requested)


def project_shape(path, xml):
    xml = xml.decode("utf-8")
    if "\0" in xml or "<!DOCTYPE" in xml:
        raise ValueError("Project encoding or DTD is outside the reviewed edits")
    root = ElementTree.fromstring(xml)
    if root.tag != "Project":
        raise ValueError("Unrecognized project file")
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
                    versions.append(pin)
                    attrs[pins[0][0]] = "<reviewed-version>"
                elif (not pins and override is None and version is not None and len(item.findall("Version")) == 1
                      and not version.attrib and not len(version)
                      and PINNED_VERSION.fullmatch(version.text or "")):
                    versions.append(version.text)
                    version.text = "<reviewed-version>"
            if item.tag == "Compile" and not (item.text or "").strip() and not (item.tail or "").strip():
                virtual = attrs.get("Link", "")
                if not len(item) and set(attrs) == {"Include", "Link"}:
                    pass
                elif (len(item) == 1 and set(attrs) == {"Include"} and item[0].tag == "Link"
                      and not item[0].attrib and not len(item[0]) and not (item[0].tail or "").strip()):
                    virtual = item[0].text or ""
                else:
                    continue
                include, virtual = include.replace("\\", "/"), virtual.replace("\\", "/")
                directory = posixpath.dirname(path)
                target = posixpath.normpath(posixpath.join(directory, include))
                if (LINK_PATH.fullmatch(target) and LINK_PATH.fullmatch(virtual)
                        and include == posixpath.relpath(target, directory)
                        and Path(target).suffix in SOURCE_SUFFIXES):
                    link = (group_index, target, virtual)
                    if link in links:
                        raise ValueError("Duplicate compile link")
                    links[link] = (group, item)
    for element in root.iter():
        if (len(element) or element.tag == "ItemGroup") and not (element.text or "").strip():
            element.text = None
        if not (element.tail or "").strip():
            element.tail = None
    return root, versions, links


def changed_project_links(path, before, after):
    try:
        old, old_versions, old_links = project_shape(path, before)
        new, new_versions, new_links = project_shape(path, after)
    except (ElementTree.ParseError, ValueError):
        return None
    targets = []
    for root, own, other in ((old, old_links, new_links), (new, new_links, old_links)):
        changed = own.keys() - other.keys()
        targets.append({target for _, target, _ in changed})
        for key in changed:
            group, item = own[key]
            group.remove(item)
            if not len(group) and not group.attrib and not (group.text or "").strip():
                root.remove(group)
    if (ElementTree.canonicalize(ElementTree.tostring(old)) !=
            ElementTree.canonicalize(ElementTree.tostring(new))
            or not (old_versions != new_versions or any(targets))):
        return None
    return targets


def git_blobs(oids, cwd):
    oids = sorted(set(oids))
    if not oids:
        return {}
    request = b"\n".join(oids) + b"\n"
    objects = subprocess.check_output(
        ["git", "cat-file", "--batch-check"], input=request, cwd=cwd, timeout=30,
    ).splitlines()
    size_total = 0
    if len(objects) != len(oids):
        raise ValueError("Incomplete changed blob list")
    for oid, obj in zip(oids, objects):
        found, kind, size = obj.split()
        if found != oid or kind != b"blob":
            raise ValueError("Unable to read a changed blob")
        size_total += int(size)
    if size_total > MAX_AUDIT_BYTES:
        raise ValueError("Changed blobs exceed the whole-source audit budget")
    batch = BytesIO(subprocess.check_output(
        ["git", "cat-file", "--batch"], input=request, cwd=cwd, timeout=30,
    ))
    blobs = {}
    for oid in oids:
        found, kind, size = batch.readline().split()
        if found != oid or kind != b"blob":
            raise ValueError("Unable to read a changed blob")
        blobs[oid] = batch.read(int(size))
        if batch.read(1) != b"\n":
            raise ValueError("Incomplete changed blob")
    return blobs


def source_requires_full(blob):
    try:
        return b"\0" in blob or bool(findings(blob.decode("utf-8")))
    except UnicodeError:
        return True


def git_requires_full(base, head, paths, *, cwd=None):
    modes = subprocess.check_output(
        ["git", "diff", "--raw", "--no-abbrev", "-z", "--no-renames", base, head, "--"], cwd=cwd,
    ).split(b"\0")
    if set(map(os.fsdecode, modes[1::2])) != set(paths):
        return True
    source, projects = set(), {}
    for record, raw_path in zip(modes[::2], modes[1::2]):
        before, after, old, new, _ = record.split()
        if before[1:] not in {b"000000", b"100644"} or after not in {b"000000", b"100644"}:
            return True
        path = os.fsdecode(raw_path)
        if path.endswith(PROJECT_SUFFIXES):
            if before != b":100644" or after != b"100644":
                return True
            projects[path] = (old, new)
        elif Path(path).suffix in SOURCE_SUFFIXES:
            source.update(oid for mode, oid in ((before[1:], old), (after, new)) if mode == b"100644")
    blobs = git_blobs(source | {oid for pair in projects.values() for oid in pair}, cwd)
    if any(source_requires_full(blobs[oid]) for oid in source):
        return True
    old_targets, new_targets = set(), set()
    for path, (old, new) in projects.items():
        targets = changed_project_links(path, blobs[old], blobs[new])
        if targets is None:
            return True
        old_targets.update(targets[0])
        new_targets.update(targets[1])
    links = old_targets | new_targets
    if not links:
        return False
    full_paths = load_rid_map(RID_MAP)["full_paths"]
    if any(path_requires_full(path, full_paths) for path in links):
        return True
    linked_blobs = set()
    for revision, required in ((base, old_targets), (head, new_targets)):
        entries = subprocess.check_output(
            ["git", "--literal-pathspecs", "ls-tree", "-rz", revision, "--", *sorted(links)], cwd=cwd,
        )
        found = set()
        for entry in filter(None, entries.split(b"\0")):
            metadata, name = entry.split(b"\t", 1)
            mode, kind, oid = metadata.split()
            if mode != b"100644" or kind != b"blob":
                return True
            found.add(os.fsdecode(name))
            linked_blobs.add(oid)
        if not required <= found:
            return True
    blobs.update(git_blobs(linked_blobs - blobs.keys(), cwd))
    return any(source_requires_full(blobs[oid]) for oid in linked_blobs)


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
