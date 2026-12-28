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
OS_NAME = re.compile(r"windows|macos|linux|osx", re.IGNORECASE)
PLATFORM_SOURCE = (
    r"TestOs\.|os-gated:|OsFact|OsTheory|OperatingSystem\.Is|RuntimeInformation\.IsOSPlatform|"
    r"DllImport|LibraryImport|NativeLibrary|System\.IO\.(Pipes|MemoryMappedFiles)|System\.Net\.Sockets|System\.Net\.Security|"
    r"(^|[^a-zA-Z0-9_])(FileInfo|DirectoryInfo|FileStream|FileSystemInfo|FileSystemWatcher|SafeFileHandle|"
    r"UnixFileMode|ProcessStartInfo|SafeProcessHandle|Socket|SslStream)([^a-zA-Z0-9_]|$)|"
    r"System\.Diagnostics\.Process|(^|[^a-zA-Z0-9_.])Process[[:space:]]*(\[|[.)?,{:]|$)|"
    r"(^|[^a-zA-Z0-9_])(File|Directory|Path)[[:space:]]*\."
)
FIXTURE_READERS = {
    "test/Galaxy.Architecture.Tests/EventSubscriptionTests.gs",
    "test/Galaxy.Architecture.Tests/ToolPlanningTests.gs",
    "test/Galaxy.Base.Tests/AnthropicStreamTests.gs",
    "test/Galaxy.Base.Tests/Protocol/ConversationProjectionTests.gs",
    "test/Galaxy.Base.Tests/ToolDispatchTests.gs",
    "test/Galaxy.Base.Tests/ToolVocabularyTests.gs",
    "test/Galaxy.Base.Tests/TurnLoopDriverTests.gs",
    "test/Galaxy.StringCatalog.Tests/VerificationTests.gs",
}
FIXTURE_PATH_CALL = re.compile(
    r"\b(?:(?:File\s*\.\s*(?:OpenRead|Read(?:AllBytes|AllLines|AllText|Lines)(?:Async)?)|"
    r"Path\s*\.\s*Combine)(?=\s*\()|DirectoryInfo\(AppContext\.BaseDirectory\)\.Parent!!\.Name)"
)
FIXTURE_ROOT = re.compile(r'\b(?:RepoPaths\.FindRepoRoot\(\)|AppContext\.BaseDirectory|FileName\("strings\.)')
METADATA_BASELINES = {
    "test/Galaxy.Architecture.Tests/async-discipline-suppressions.txt",
    "test/Galaxy.Architecture.Tests/core-exposed.txt",
}
GENERATED_PROJECT_GRAPH = "ci/project-graph.json"
REVIEWED_PROJECT_REFERENCES = {
    "src/Galaxy.Runtime.Core/Galaxy.Runtime.Core.gsproj",
    "src/Galaxy.Runtime.Replay/Galaxy.Runtime.Replay.gsproj",
}
# Leave transport implementation outside these reviewed managed portions.
MANAGED_SECTIONS = {
    "src/Galaxy.Base/Network/WireResponse.gs": (
        r"(?m)^public sealed class WireError \{", r"(?m)^public enum TransportFailureKind\b"),
    "src/Galaxy.Runtime.Core/Network/EngineFetch.gs": (
        r"(?m)^    internal func CreateProviderTurn\(providers ProviderRegistry, key ProviderKey,",
        r"(?m)^    internal async func SendAsync\("),
}
MIXED_FIXTURES_AND_ADAPTERS = {
    "src/Galaxy.Runtime.Core/Agent/SendRequests.gs",
    "src/Galaxy.Runtime.Core/Network/ProviderHttpClient.gs",
    "src/Galaxy.Runtime.Core/PromptPreparation/SessionPromptInputs.gs",
    "src/Galaxy.Runtime.Core/Scopes/EngineScope.gs",
    "src/Galaxy.Runtime.Core/Scopes/LiveSession.gs",
    "test/Galaxy.Architecture.Tests/RequestPipelineTests.gs",
    "test/Galaxy.Architecture.Tests/SystemPromptPurityTests.gs",
    "test/Galaxy.Base.Tests/BuiltinToolPlanTests.gs",
    "test/Galaxy.Base.Tests/PreparedPromptContextTests.gs",
    "test/Galaxy.Base.Tests/Protocol/SessionKernelTests.gs",
    "test/Galaxy.Base.Tests/ProviderDispatchTests.gs",
    "test/Galaxy.Base.Tests/SystemPromptAssemblerTests.gs",
    "test/Galaxy.SchemaGen.Tests/SessionEventUnionTests.gs",
    "test/Galaxy.StringCatalog.Tests/VerificationTests.gs",
    "tools/Galaxy.StringCatalog/Program.gs",
}
DIFF_PLATFORM_SOURCE = re.compile(
    PLATFORM_SOURCE.replace("[[:space:]]", r"\s") +
    r"|SocketException|SocketError|TlsVersionUnsupportedException|X509|DllNotFoundException|"
    r"PublishAot|RuntimeIdentifier|[a-zA-Z0-9_]\.ConnectAsync\s*\(|"
    r"HttpRequestError\.(?:SecureConnectionError|NameResolutionError|ConnectionError|VersionNegotiationError)"
)
MANAGED_CATALOG_READ = re.compile(
    r'\bFile\.ReadAllText\((?:Path\.Combine\(directory, |FileName\()'
    r'"(?:prompt-)?strings\.map\.json"\)\)'
)
SESSION_SETTINGS_FIXTURE = re.compile(r'\bFile\.WriteAllText\(directory\.ChildPath\("(?:settings|providers)\.json"\),')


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
        if path != GENERATED_PROJECT_GRAPH and matching(path, mapping["full"], recursive=True):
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


def managed_project_shape(path, text):
    root = ElementTree.fromstring(text)
    if root.tag != "Project":
        raise ValueError("Unrecognized project file")
    for group in root.findall("ItemGroup"):
        if group.attrib:
            continue
        for item in list(group):
            attributes = item.attrib
            include = attributes.get("Include", "")
            shared = re.fullmatch(r"\.\./Shared/([A-Za-z][A-Za-z0-9]*\.gs)", include)
            target = posixpath.normpath(posixpath.join(posixpath.dirname(path), include.replace("\\", "/")))
            if len(item) == 0 and not (item.text or "").strip() and (
                item.tag == "Compile" and shared and target == f"src/Shared/{shared[1]}"
                and attributes == {"Include": include, "Link": shared[1]}
                or item.tag == "ProjectReference" and re.fullmatch(r"[A-Za-z0-9.\\/-]+", include)
                and target in REVIEWED_PROJECT_REFERENCES
                and attributes == {"Include": include}
            ):
                group.remove(item)
    for element in root.iter():
        if len(element) and not (element.text or "").strip():
            element.text = None
        if not (element.tail or "").strip():
            element.tail = None
        if element.tag == "ItemGroup" and not len(element) and not (element.text or "").strip():
            element.text = None
    return ElementTree.canonicalize(ElementTree.tostring(root))


def git_platform_source(base, head, paths, *, cwd=None):
    modes = subprocess.check_output(
        ["git", "--literal-pathspecs", "diff", "--raw", "-z", "--no-renames", base, head, "--", *paths], cwd=cwd,
    ).split(b"\0")
    for record in modes[:-1:2]:
        before, after, *_ = record.split()
        if before[1:] not in {b"000000", b"100644"} or after not in {b"000000", b"100644"}:
            return True

    def grep(candidates, quiet):
        result = subprocess.run(
            ["git", "--literal-pathspecs", "grep", "-q" if quiet else "-h", "-a", "-E",
             PLATFORM_SOURCE, base, head, "--", *candidates],
            check=False, cwd=cwd, capture_output=not quiet,
        )
        if result.returncode not in (0, 1):
            result.check_returncode()
        return result

    def blob(revision, path):
        result = subprocess.run(["git", "show", f"{revision}:{path}"], cwd=cwd, capture_output=True)
        return result.stdout.decode("utf-8") if result.returncode == 0 else None

    def changed(paths, context):
        diff = subprocess.check_output(
            ["git", "--literal-pathspecs", "diff", "--no-ext-diff", "--no-textconv",
             f"--unified={context}", base, head, "--", *paths], cwd=cwd,
        )
        return [line[1:] for line in os.fsdecode(diff).splitlines()
                if line.startswith(("+", "-", " ")) and not line.startswith(("+++", "---"))]

    projects = [p for p in paths if p.endswith(".gsproj")]
    for path in projects:
        before, after = (blob(revision, path) for revision in (base, head))
        if before is None or after is None:
            return True
        try:
            if managed_project_shape(path, before) != managed_project_shape(path, after):
                return True
        except (ElementTree.ParseError, ValueError):
            return True

    for path in MANAGED_SECTIONS.keys() & set(paths):
        portions = []
        for revision in (base, head):
            text = blob(revision, path)
            if text is None:
                return True
            markers = [list(re.finditer(pattern, text)) for pattern in MANAGED_SECTIONS[path]]
            if any(len(matches) != 1 for matches in markers):
                return True
            start, end = (matches[0].start() for matches in markers)
            if start >= end or DIFF_PLATFORM_SOURCE.search(text[start:end]):
                return True
            prefix = text[:start]
            if path == "src/Galaxy.Base/Network/WireResponse.gs":
                prefix = re.sub(r"(?m)^import System\.Collections\.Immutable\n", "", prefix)
            portions.append((prefix, text[end:]))
        if portions[0] != portions[1]:
            return True

    mixed = [p for p in paths if p in MIXED_FIXTURES_AND_ADAPTERS]
    for path in mixed:
        lines = changed([path], 2)
        if path == "test/Galaxy.Base.Tests/Protocol/SessionKernelTests.gs":
            lines = [SESSION_SETTINGS_FIXTURE.sub("", line) for line in lines]
        if not lines or any(DIFF_PLATFORM_SOURCE.search(
                MANAGED_CATALOG_READ.sub("", FIXTURE_PATH_CALL.sub("", line) if FIXTURE_ROOT.search(line) else line))
                for line in lines):
            return True

    ordinary = [p for p in paths if p.endswith((".gs", ".cs")) and
                p not in FIXTURE_READERS | METADATA_BASELINES | MIXED_FIXTURES_AND_ADAPTERS |
                MANAGED_SECTIONS.keys()]
    if ordinary and grep(ordinary, True).returncode == 0:
        return True

    platform = re.compile(PLATFORM_SOURCE.replace("[[:space:]]", r"\s"))
    fixtures = [p for p in paths if p in FIXTURE_READERS - MIXED_FIXTURES_AND_ADAPTERS]
    if fixtures and any(platform.search(FIXTURE_PATH_CALL.sub("", line) if FIXTURE_ROOT.search(line) else line)
                        for line in os.fsdecode(grep(fixtures, False).stdout).splitlines()):
        return True

    metadata = [p for p in paths if p in METADATA_BASELINES]
    if metadata:
        # Unchanged platform signatures in a baseline do not imply a platform change.
        return any(platform.search(line) for line in changed(metadata, 0))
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
        selected = select_rids(paths, pr_labels(), lambda candidates: git_platform_source(merge_base, head, candidates))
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
