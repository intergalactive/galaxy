"""Compute an advisory component plan. Never emit workflow selection outputs."""

import argparse
from collections import defaultdict
from fnmatch import fnmatchcase
from hashlib import sha256
import json
import os
from pathlib import Path, PurePosixPath
import re
import subprocess
import sys
from tempfile import TemporaryDirectory
from xml.etree import ElementTree as ET

from classify_changes import (
    DEFAULT_PR_RIDS, classify, decode_diff, git_requires_full, lightweight,
    matching, pr_labels, select_rids,
)
from checkpoint_p02 import RIDS


ROOT = Path(__file__).resolve().parents[1]
RID_DEFINITION = "ci/checkpoint_p02.py"
PROJECT_GRAPH = "ci/project-graph.json"
RID_MAP_PATH = "ci/rid-change-map.json"
GRAPH_VERSION = 2
GRAPH_FIX = "MSBUILDDISABLENODEREUSE=1 python3 ci/component_shadow.py generate"
POLICY = ("ci/component-map.json", RID_MAP_PATH, PROJECT_GRAPH, RID_DEFINITION,
          "ci/audit_rid_platform.py", "ci/classify_changes.py", "ci/component_shadow.py")
SHA = re.compile(r"[0-9a-f]{40}")
PR_PUBLISH_RIDS = ("linux-x64", "linux-musl-arm64", "osx-arm64", "win-x64")
PLATFORM_SOURCE = (
    r"TestOs\.|os-gated:|OsFact|OsTheory|OperatingSystem\.Is|RuntimeInformation\.IsOSPlatform|"
    r"DllImport|LibraryImport|NativeLibrary|System\.IO\.(Pipes|MemoryMappedFiles)|System\.Net\.Sockets|System\.Net\.Security|"
    r"(^|[^a-zA-Z0-9_])(FileInfo|DirectoryInfo|FileStream|FileSystemInfo|FileSystemWatcher|SafeFileHandle|"
    r"UnixFileMode|ProcessStartInfo|SafeProcessHandle|Socket|SslStream)([^a-zA-Z0-9_]|$)|"
    r"System\.Diagnostics\.Process|(^|[^a-zA-Z0-9_.])Process[[:space:]]*(\[|[.)?,{:]|$)|"
    r"(^|[^a-zA-Z0-9_])(File|Directory|Path)[[:space:]]*\."
)
EXTRA_PLATFORM = (
    r"(^|[^[:alnum:]_])(windows|linux|macos|osx|win32|darwin|freebsd|android|"
    r"x64|x86|arm64|musl|glibc|libc)([^[:alnum:]_]|$)"
)
# This lexical guard is a heuristic. Shadow mode does not skip jobs; full runs reveal missed failures.
PROMPT_HOST_API = (
    r"(^|[^[:alnum:]_])(RuntimeInformation|OperatingSystem|OSPlatform|OSVersion|OSDescription|"
    r"OSArchitecture|ProcessArchitecture|RuntimeIdentifier|FrameworkDescription|"
    r"Is64BitOperatingSystem|Is64BitProcess|ProcessorCount|MachineName|SystemDirectory|"
    r"GetEnvironmentVariable|GetEnvironmentVariables|GetFolderPath|UserName|UserDomainName|"
    r"CurrentDirectory|NewLine|AppendLine|IsLittleEndian|"
    r"DirectorySeparatorChar|AltDirectorySeparatorChar|PathSeparator|VolumeSeparatorChar)"
    r"([^[:alnum:]_]|$)"
)
PROMPT_RID_REASON = "reviewed-prompt-rids"
BROAD_CANDIDATE = "shadow-broad"
PRODUCT_ROOTS = {"src", "test", "strings", "schema", "schemas", "conformance"}
BROAD_PLATFORM_PATH = re.compile(
    r"(?:^|[/._-])(?:native|windows|linux|macos|osx|win32|darwin|freebsd|android|"
    r"x64|x86|arm64|musl|glibc|libc)(?=$|[/._-])", re.I)
BROAD_TEST_GATE = (
    r"os-gated:|(^|[^[:alnum:]_])(OsFact|OsTheory|SupportedOSPlatform|UnsupportedOSPlatform|"
    r"TestOs|OperatingSystem|RuntimeInformation|IsOSPlatform|OSPlatform|OSVersion)([^[:alnum:]_]|$)"
)
BROAD_PLATFORM_HUNK = re.compile(
    rb"(?<![a-zA-Z0-9])(?:windows|linux|macos|osx|win32|darwin|freebsd|android|"
    rb"x64|x86|arm64|musl|glibc|libc)(?![a-zA-Z0-9])"
    rb"|(?<![a-zA-Z0-9_])(?:RuntimeInformation|OperatingSystem|OSPlatform|OSVersion|OSDescription|"
    rb"OSArchitecture|ProcessArchitecture|RuntimeIdentifier|Is64BitOperatingSystem|Is64BitProcess|"
    rb"DllImport|LibraryImport|NativeLibrary|SupportedOSPlatform|UnsupportedOSPlatform|"
    rb"DirectorySeparatorChar|AltDirectorySeparatorChar|PathSeparator|VolumeSeparatorChar|"
    rb"NewLine|AppendLine|GetFolderPath|UnixFileMode|GetUnixFileMode|SetUnixFileMode|chmod|chown|umask|"
    rb"FileSecurity|DirectorySecurity|FileSystemAccessRule|GetAccessControl|SetAccessControl|"
    rb"CreateSymbolicLink|ResolveLinkTarget|LinkTarget|CreateHardLink|ReparsePoint|"
    rb"symlink|symlinkat|readlink|readlinkat|lstat|"
    rb"SafeFileHandle|SafeProcessHandle|ProcessStartInfo|Process\s*\.\s*Start|CreateProcess|posix_spawn|execve|"
    rb"Socket|SocketAddress|SocketException|UnixDomainSocketEndPoint|SslStream|TestOs|OsFact|OsTheory)"
    rb"(?![a-zA-Z0-9_])|os-gated:|System\s*\.\s*Net\s*\.\s*(?:Sockets|Security)\b",
    re.I,
)
PROMPT_COVERAGE = "conformance/coverage/P03.49.json"
PROMPT_SPEC_TABLE = "conformance/spec-tables/P03.49.json"
PROMPT_TEST_PREFIXES = ("xunit:Galaxy.Architecture.Tests.SystemPromptPurityTests.",
                        "xunit:Galaxy.Base.Tests.SystemPromptAssemblerTests.")
PROMPT_FIXTURE_LINES = {
    "test/Galaxy.Architecture.Tests/SystemPromptPurityTests.gs": {
        b'using let core = ManagedAssembly(Path.Combine(AppContext.BaseDirectory, "Galaxy.Runtime.Core.dll"))',
        b'using let tagCatalog = ManagedAssembly(Path.Combine(AppContext.BaseDirectory, "Galaxy.Base.dll"))',
        b'using let strings = ManagedAssembly(Path.Combine(AppContext.BaseDirectory, "Galaxy.Base.Strings.dll"))',
    },
    "test/Galaxy.Base.Tests/SystemPromptAssemblerTests.gs": {
        b'let path = Path.Combine(RepoPaths.FindRepoRoot(), "test", "Galaxy.Base.Tests", "Goldens",',
        br'let json = "{\"currentWorkingDirectory\":\"/workspace\",\"osType\":\"Linux\"" +',
    },
}


def git(root, *args):
    return subprocess.check_output(["git", "-C", root, *args], timeout=30)


def is_graph_input(path):
    return bool(path) and (
        Path(path).suffix in (".csproj", ".gsproj", ".slnx")
        or Path(path).name.startswith("Directory.Build.")
        or Path(path).name.lower() in ("directory.packages.props", "global.json", "nuget.config")
        or path.startswith("ci/Graph/")
        or path in (".gitattributes", RID_DEFINITION, "ci/component_shadow.py")
    )


def tracked_paths(root):
    return set(os.fsdecode(git(root, "ls-files", "-z")).split("\0")) - {""}


def graph_inputs(root, imports=()):
    tracked = tracked_paths(root)
    if missing := set(imports) - tracked:
        raise ValueError("Untracked repo-local MSBuild imports; regenerate from a clean checkout: "
                         + ", ".join(sorted(missing)))
    inputs = sorted(set(filter(is_graph_input, tracked)) | set(imports))
    if links := [path for path in inputs if (root / path).is_symlink()]:
        raise ValueError("Repository graph inputs must not be symbolic links: " + ", ".join(links))
    return inputs


def recorded_imports(root, imports, projects):
    tracked = tracked_paths(root)
    # Restore writes these beside intermediates, with a name tied to the importing project.
    restore_names = {Path(project).name + suffix for project in projects
                     for suffix in (".nuget.g.props", ".nuget.g.targets")}
    return sorted(path for path in imports if path in tracked or Path(path).name not in restore_names)


def msbuild_document(path):
    if path.is_symlink() or not path.is_file():
        return False
    try:
        with path.open("rb") as source:
            _, element = next(ET.iterparse(source, events=("start",)))
        return element.tag in ("Project", "{http://schemas.microsoft.com/developer/msbuild/2003}Project")
    except (ET.ParseError, LookupError, StopIteration, ValueError):
        return False


def graph_changed(root, base, head):
    if not all(SHA.fullmatch(commit) for commit in (base, head)):
        raise ValueError("Invalid graph diff identity")
    paths = set(os.fsdecode(git(root, "diff", "--name-only", "-z", "--no-renames", base, head, "--")).split("\0")) - {""}
    if any(path == PROJECT_GRAPH or is_graph_input(path) for path in paths):
        return True
    if not paths:
        return False
    imports = json.loads((root / PROJECT_GRAPH).read_text())["imports"]
    # A new conditional or wildcard import need not have appeared in the previous evaluation.
    return not paths.isdisjoint(imports) or any(
        (root / path).is_symlink() or msbuild_document(root / path) for path in paths)


def fingerprint(root, imports=()):
    return sha256(json.dumps([(path, sha256((root / path).read_bytes()).hexdigest())
                              for path in graph_inputs(root, imports)]).encode()).hexdigest()


def graph_current(root, graph):
    imports = graph.get("imports")
    return (graph["version"] == GRAPH_VERSION and isinstance(imports, list)
            and all(isinstance(path, str) for path in imports) and imports == sorted(set(imports))
            and graph["inputs"] == fingerprint(root, imports))


def check_fingerprint(root):
    try:
        graph = json.loads((root / PROJECT_GRAPH).read_text())
        return graph_current(root, graph)
    except (OSError, ValueError, KeyError, TypeError, AttributeError, subprocess.SubprocessError):
        return False


def generate(root):
    projects = [path for path in graph_inputs(root)
                if path.endswith((".gsproj", ".csproj")) and not path.startswith("ci/Graph/")]
    scratch = root / "artifacts"
    scratch.mkdir(exist_ok=True)
    with TemporaryDirectory(prefix="project-graph-", dir=scratch) as area:
        manifest, destination = Path(area) / "manifest", Path(area) / "edges"
        manifest.write_text(",".join(RIDS) + "\n" + "\n".join(projects) + "\n")
        output = Path(area) / "bin"
        subprocess.run(["dotnet", "build", "ci/Graph/Graph.csproj", "-nr:false", "-v:q", "-o", output],
                       cwd=root, check=True, timeout=60)
        subprocess.run(["dotnet", output / "Graph.dll", root, manifest, destination],
                       cwd=root, check=True, timeout=180)
        edges = {path: [] for path in projects}
        tests, imports = set(), set()
        for line in destination.read_text().splitlines():
            action, project, *value = line.split("\t")
            if action == "import":
                imports.add(project)
                continue
            if project not in edges or (value and value[0] not in edges):
                raise ValueError(f"Untracked project in evaluated graph: {line}")
            if action == "test":
                tests.add(project)
            else:
                edges[project].append(value[0])

    # Only solution test suites have product TRX; spike and fixture projects
    # still participate in the evaluated graph and its prerequisite closure.
    imports = recorded_imports(root, imports, projects)
    solution = {entry.get("Path") for entry in ET.parse(root / "Galaxy.slnx").iter("Project")}
    return {"version": GRAPH_VERSION, "inputs": fingerprint(root, imports), "imports": imports, "projects": edges,
            "suites": sorted(tests & solution)}


def closure(graph, initial):
    found = set(initial)
    todo = list(found)
    while todo:
        for node in graph[todo.pop()]:
            if node not in found:
                found.add(node)
                todo.append(node)
    return found


def platform_risk(workspace, merge_base, head, paths, *extra_patterns):
    patterns = [arg for pattern in (PLATFORM_SOURCE, EXTRA_PLATFORM, *extra_patterns) for arg in ("-e", pattern)]
    result = subprocess.run(["git", "-C", workspace, "--literal-pathspecs", "grep", "-qaiE",
                             *patterns, merge_base, head, "--", *paths], timeout=15)
    if result.returncode not in (0, 1):
        result.check_returncode()
    return result.returncode == 0


def broad_platform_risk(workspace, merge_base, head, paths):
    patch = git(workspace, "--literal-pathspecs", "diff", "--no-renames", "--no-ext-diff", "--no-textconv",
                "--no-color", "--unified=0", merge_base, head, "--", *paths)
    if b"\0" in patch:
        return True
    in_hunk = False
    for line in patch.split(b"\n"):
        if line.startswith(b"diff --git "):
            in_hunk = False
        elif line.startswith(b"@@ "):
            in_hunk = True
        elif in_hunk:
            if line.startswith((b"+", b"-")) and BROAD_PLATFORM_HUNK.search(line[1:]):
                return True
        elif (line.startswith((b"old mode ", b"new mode ", b"Binary files ", b"GIT binary patch"))
              or line.startswith((b"index ", b"new file mode ", b"deleted file mode "))
              and line.endswith((b" 100755", b" 120000", b" 160000"))):
            return True
    # A hunk in a test body may leave its OS gate on an unchanged line.
    tests = [path for path in paths if path.startswith("test/")]
    if not tests:
        return False
    result = subprocess.run(["git", "-C", workspace, "--literal-pathspecs", "grep", "-qaE",
                             BROAD_TEST_GATE, merge_base, head, "--", *tests], timeout=15)
    if result.returncode not in (0, 1):
        result.check_returncode()
    return result.returncode == 0


def load_prompt_coverage(workspace, revision):
    def unique_object(pairs):
        result = dict(pairs)
        if len(result) != len(pairs):
            raise ValueError("Duplicate prompt metadata key")
        return result

    coverage, spec = (json.loads(git(workspace, "show", f"{revision}:{path}"), object_pairs_hook=unique_object)
                      for path in (PROMPT_COVERAGE, PROMPT_SPEC_TABLE))
    if (not isinstance(coverage, dict) or not coverage or spec != {"testCoverage": coverage}
            or any(not isinstance(refs, list) or not refs
                   or any(not isinstance(ref, str) or not ref.startswith(PROMPT_TEST_PREFIXES) for ref in refs)
                   or len(set(refs)) != len(refs)
                   for refs in coverage.values())):
        raise ValueError("Unexpected prompt coverage metadata")
    return coverage


def prompt_inputs_safe(workspace, merge_base, head, paths):
    metadata = {PROMPT_COVERAGE, PROMPT_SPEC_TABLE}
    check_metadata = bool(metadata.intersection(paths))
    expected = set(paths) | (metadata if check_metadata else set())
    for revision in (merge_base, head):
        records = git(workspace, "--literal-pathspecs", "ls-tree", "-zl", revision, "--", *sorted(expected))
        present = set()
        for record in records.split(b"\0")[:-1]:
            attrs, name = record.split(b"\t", 1)
            mode, kind, _, size = attrs.split()
            if mode != b"100644" or kind != b"blob" or int(size) > 128 * 1024:
                return False
            present.add(os.fsdecode(name))
        if present != expected:
            return False
    if check_metadata:
        try:
            if load_prompt_coverage(workspace, merge_base).keys() != load_prompt_coverage(workspace, head).keys():
                return False
        except (TypeError, ValueError):
            return False
    ordinary = sorted(set(paths) - PROMPT_FIXTURE_LINES.keys())
    if ordinary and platform_risk(workspace, merge_base, head, ordinary, PROMPT_HOST_API):
        return False
    for path in set(paths) & PROMPT_FIXTURE_LINES.keys():
        for revision in (merge_base, head):
            result = subprocess.run(["git", "-C", workspace, "--literal-pathspecs", "grep", "-ahiE",
                                     "-e", PLATFORM_SOURCE, "-e", EXTRA_PLATFORM, "-e", PROMPT_HOST_API,
                                     revision, "--", path],
                                    capture_output=True, timeout=15)
            if result.returncode not in (0, 1):
                result.check_returncode()
            matches = [line.strip() for line in result.stdout.splitlines()]
            if not set(matches) <= PROMPT_FIXTURE_LINES[path] or len(matches) != len(set(matches)):
                return False
    return True


def product_directory(path):
    parts = path.split("/")
    if parts[0] not in PRODUCT_ROOTS or len(parts) < 2:
        return None
    depth = 3 if parts[0] in {"src", "test"} else 2
    return "/".join(parts[:depth]) if len(parts) > depth else "/".join(parts[:-1])


def candidate(graph, policy, paths, labels, platform_source, event="pull_request", *, prompt_safe=None,
              broad_full=None):
    direct = graph["projects"]
    suites = set(graph["suites"])
    by_directory = defaultdict(list)
    for project in direct:
        by_directory[str(PurePosixPath(project).parent)].append(project)
    directories = {directory: projects[0] for directory, projects in by_directory.items() if len(projects) == 1}
    reverse = defaultdict(set, {project: set() for project in direct})
    for project, refs in direct.items():
        for ref in refs:
            reverse[ref].add(project)
    mandatory = {directories[name] for name in policy["mandatory"]}
    if not mandatory.issubset(suites):
        raise ValueError("mandatory suite absent from the evaluated solution")

    rids = tuple(RIDS)
    impacted = set()
    reason = "reviewed-pilot"
    unowned = False
    _, publish, wire = classify(paths)
    inputs = [path for path in paths if not lightweight(path)]
    full_owners = {owner for path in inputs for pattern, owner in policy.get("full-owners", {}).items()
                   if fnmatchcase(path, pattern)}
    for path in inputs:
        directory = max((name for name in by_directory if path.startswith(name + "/")), key=len, default="")
        physical = by_directory.get(directory, [])
        explicit = {directories[item] for pattern, owners in policy["owners"].items()
                    if fnmatchcase(path, pattern) for item in owners}
        unowned |= len(physical) > 1 or not (physical or explicit)
        impacted.update(set(physical) | explicit)
    if event != "pull_request":
        reason = "non-pr"
    elif not paths:
        reason = "empty-diff"
    elif "ci:full" in labels:
        reason = "full-label"
    elif full_owners:
        reason = "full-owner:" + ",".join(sorted(full_owners))
    elif broad_full is not None:
        if (any(matching(path, broad_full, recursive=True) or is_graph_input(path) for path in paths)
                or not set(paths).isdisjoint(graph.get("imports", ()))):
            reason = "full-input"
        elif not inputs or any(not product_directory(path) for path in inputs):
            reason = "non-product-input"
        elif unowned:
            reason = "unknown-or-ambiguous-owner"
        elif any(BROAD_PLATFORM_PATH.search(path) for path in inputs):
            reason = "platform-path"
        elif platform_source(inputs):
            reason = "platform-or-full-rid"
        else:
            requested = set(DEFAULT_PR_RIDS) | {rid for rid in RIDS if f"ci:{rid}" in labels}
            rids = tuple(rid for rid in RIDS if rid in requested)
            reason = BROAD_CANDIDATE
    elif not inputs:
        rids = select_rids(paths, labels)
        reason = "requested-rids" if rids else "known-docs"
    elif unowned:
        reason = "unknown-or-ambiguous-owner"
    elif prompt_safe and any(path.startswith("src/Galaxy.Runtime.Core/Prompts/") for path in paths) and all(
            lightweight(path) or path in policy["prompt-rid-pilot"] for path in paths):
        if prompt_safe([path for path in paths if not lightweight(path)]):
            requested = set(DEFAULT_PR_RIDS) | {rid for rid in RIDS if f"ci:{rid}" in labels}
            rids = tuple(rid for rid in RIDS if rid in requested)
            reason = PROMPT_RID_REASON
        else:
            reason = "unsafe-prompt-input"
    elif all(lightweight(path) or path in policy["pilot"] for path in paths):
        rids = select_rids(paths, labels, lambda changed: platform_source(
            [path for path in changed if not lightweight(path)]))
        if set(rids) == set(RIDS):
            reason = "platform-or-full-rid"
    else:
        reason = "unreviewed-input"

    if reason in ("reviewed-pilot", "requested-rids", PROMPT_RID_REASON, BROAD_CANDIDATE):
        affected = closure(reverse, impacted)
        tests = suites if reason == PROMPT_RID_REASON else (affected & suites) | mandatory
        needed = closure(direct, affected | tests)
    elif reason == "known-docs":
        affected = tests = needed = set()
    else:
        return full(reason, direct, suites, event=event)

    return {
        "reason": reason, "rids": list(rids), "wire": wire,
        "publish": planned_publish(rids, event) if publish else {},
        "suites": sorted(Path(suite).parent.name for suite in tests),
        "catalog_suites": sorted(Path(suite).parent.name for suite in suites),
        "components": {project: (
            "changed-input" if project in impacted else "mandatory-suite" if project in mandatory and rids else
            "reverse-dependent" if project in affected else "build-prerequisite" if project in needed else
            "retained-for-rid-pilot" if reason == PROMPT_RID_REASON else
            "outside-closure"
        ) for project in direct},
        "compile": "full" if rids else "none",
        "reports": expected_reports(rids, wire),
    }


def expected_reports(rids, wire):
    return sorted([f"{prefix}-{rid}" for rid in rids for prefix in ("trx", "checkpoint-p02")]
                  + [f"checkpoint-p01-{rid}" for rid in rids if rid in ("linux-x64", "osx-arm64", "win-x64")]
                  + (["junit-conformance-wire"] if wire else []))


def planned_publish(rids, event):
    if event == "pull_request":
        return {rid: ["aot"] for rid in rids if rid in PR_PUBLISH_RIDS}
    return {rid: ["aot", "r2r"] for rid in rids}


def full(reason, projects=(), suites=(), *, event="pull_request"):
    return {"reason": reason, "rids": list(RIDS), "wire": True, "compile": "full",
            "publish": planned_publish(RIDS, event),
            "reports": expected_reports(RIDS, True),
            "suites": sorted(Path(suite).parent.name for suite in suites),
            "catalog_suites": sorted(Path(suite).parent.name for suite in suites),
            "components": dict.fromkeys(projects, "full-fallback")}


def existing_coverage(paths, labels, detect_platform):
    rids = select_rids(paths, labels, detect_platform)
    _, publish, wire = classify(paths)
    return {"rids": list(rids), "wire": wire,
            "publish": planned_publish(rids, "pull_request") if publish else {}}


def prompt_omissions(existing, selected):
    return {"rids": sorted(set(existing["rids"]) - set(selected["rids"])),
            "publish": {rid: forms for rid, forms in existing["publish"].items() if rid not in selected["publish"]}}


def plan(workspace, base, head, checkout, event, labels):
    identity = {"version": 1, "event": event, "base": base, "head": head, "checkout": checkout,
                "pr": int(os.environ.get("PR_NUMBER", "0")),
                "run": int(os.environ.get("GITHUB_RUN_ID", "0")),
                "attempt": int(os.environ.get("GITHUB_RUN_ATTEMPT", "0")),
                "merge_base": None, "policy": None, "labels": []}
    projects, suites = (), ()
    try:
        if not all(SHA.fullmatch(value) for value in (base, head, checkout)):
            raise ValueError("Invalid commit identity")
        if event == "pull_request":
            merge_base = git(workspace, "merge-base", base, head).decode().strip()
            if not SHA.fullmatch(merge_base):
                raise ValueError("Invalid merge-base identity")
            identity["merge_base"] = merge_base
        if labels is None:
            labels = pr_labels() if event == "pull_request" else []
        identity["labels"] = sorted(labels)
        if git(ROOT, "rev-parse", "HEAD").decode().strip() != base:
            raise ValueError("Policy is not checked out at the base commit")
        policy_hash = sha256(b"".join((ROOT / path).read_bytes() for path in POLICY)).hexdigest()
        identity["policy"] = policy_hash
        graph = json.loads((ROOT / PROJECT_GRAPH).read_text())
        if not isinstance(graph["projects"], dict) or not isinstance(graph["suites"], list) or any(
                not isinstance(suite, str) for suite in graph["suites"]):
            raise ValueError("Invalid graph catalog")
        projects, suites = graph["projects"], graph["suites"]
        mapping = json.loads((ROOT / "ci/component-map.json").read_text())
        full_globs = json.loads((ROOT / RID_MAP_PATH).read_text())["shadow_full"]
        broad_policy = {key: mapping[key] for key in ("owners", "full-owners", "mandatory")}
        # The graph has its own identity in the existing policy digest. A graph
        # refresh or an enforced reduced-list promotion does not restart this RID cohort.
        broad_digest = sha256(json.dumps([BROAD_CANDIDATE, broad_policy, full_globs,
                                         *(sha256((ROOT / path).read_bytes()).hexdigest()
                                           for path in POLICY if path not in (
                                               PROJECT_GRAPH, "ci/component-map.json", RID_MAP_PATH))],
                                         sort_keys=True).encode()).hexdigest()
        identity["candidates"] = {
            BROAD_CANDIDATE: {"policy": broad_digest,
                              **full("stale-graph" if event == "pull_request" else "non-pr",
                                     projects, suites, event=event)},
        }
        if not graph_current(ROOT, graph):
            return {**identity, **full("stale-graph", projects, suites, event=event)}
        if event != "pull_request":
            return {**identity, **full("non-pr", projects, suites, event=event)}
        diff = git(workspace, "diff", "--name-only", "-z", "--no-renames", merge_base, head, "--")
        paths = decode_diff(diff) if diff else []
        identity["product_directories"] = sorted({directory for path in paths if not lightweight(path)
                                                  if (directory := product_directory(path))})
        tracked = set(os.fsdecode(git(workspace, "ls-tree", "-r", "--name-only", "-z", merge_base)).split("\0"))
        mapping["pilot"] = [path for path in mapping["pilot"] if path in tracked]
        detect_platform = lambda risky: platform_risk(workspace, merge_base, head, risky)
        deployed_platform = lambda risky: git_requires_full(merge_base, head, risky, cwd=workspace)
        detect_broad_platform = lambda risky: broad_platform_risk(workspace, merge_base, head, risky)
        prompt_safe = lambda inputs: prompt_inputs_safe(workspace, merge_base, head, inputs)
        selected = candidate(graph, mapping, paths, labels, detect_platform, prompt_safe=prompt_safe)
        broad = candidate(graph, mapping, paths, labels, detect_broad_platform, broad_full=full_globs)
        identity["candidates"][BROAD_CANDIDATE].update(broad)
        result = {**identity, **selected}
        if "ci:full" in labels:
            normal_labels = set(labels) - {"ci:full"}
            result["existing_without_full_label"] = existing_coverage(paths, normal_labels, deployed_platform)
            result["without_full_label"] = candidate(graph, mapping, paths, normal_labels, detect_platform,
                                                    prompt_safe=prompt_safe)
            broad = candidate(graph, mapping, paths, normal_labels, detect_broad_platform, broad_full=full_globs)
            identity["candidates"][BROAD_CANDIDATE]["without_full_label"] = broad
            if result["without_full_label"]["reason"] == PROMPT_RID_REASON:
                result["would_skip_without_full_label"] = prompt_omissions(result["existing_without_full_label"],
                                                                        result["without_full_label"])
        elif selected["reason"] == PROMPT_RID_REASON:
            result["would_skip"] = prompt_omissions(existing_coverage(paths, labels, deployed_platform), selected)
        return result
    except (OSError, ValueError, TypeError, KeyError, subprocess.SubprocessError) as error:
        print(f"Component shadow could not classify: {error}", file=sys.stderr)
        if BROAD_CANDIDATE in identity.get("candidates", {}):
            broad = identity["candidates"][BROAD_CANDIDATE]
            identity["candidates"][BROAD_CANDIDATE] = {
                "policy": broad["policy"], **full("invalid-or-unavailable-policy", projects, suites, event=event),
            }
        return {**identity, **full("invalid-or-unavailable-policy", projects, suites, event=event)}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("mode", choices=("generate", "check", "check-fingerprint", "plan", "drift"))
    parser.add_argument("--out", type=Path)
    args = parser.parse_args()
    snapshot = ROOT / PROJECT_GRAPH
    stale = f"Project graph drift: run `{GRAPH_FIX}` and commit {PROJECT_GRAPH}.\n"
    if args.mode == "check-fingerprint":
        if not check_fingerprint(ROOT):
            parser.exit(1, stale)
        return
    if args.mode == "drift":
        print(str(graph_changed(ROOT, os.environ["BASE_SHA"], os.environ["HEAD_SHA"])).lower())
        return
    if args.mode == "plan":
        if not args.out:
            parser.error("--out is required for a shadow plan")
        event = os.environ["GITHUB_EVENT_NAME"]
        report = plan(Path.cwd(), os.environ["BASE_SHA"], os.environ["HEAD_SHA"],
                      os.environ["GITHUB_SHA"], event, None)
        args.out.write_text(json.dumps(report, indent=2, sort_keys=True) + "\n")
        print(f"Advisory: {report['reason']}; {len(report['rids'])}/{len(RIDS)} RIDs, "
              f"{len(report['suites'])}/{len(report['catalog_suites'])} suites; no jobs changed.")
        return
    generated = json.dumps(generate(ROOT), indent=2, sort_keys=True) + "\n"
    if args.mode == "check":
        if not snapshot.is_file() or snapshot.read_text() != generated:
            parser.exit(1, stale)
    else:
        snapshot.write_text(generated)


if __name__ == "__main__":
    main()
