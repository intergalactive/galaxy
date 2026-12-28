import json
import os
from pathlib import Path
import subprocess
import tempfile
from textwrap import dedent
import unittest

from audit_rid_allowlist import check_allowlist, findings
import classify_changes
from classify_changes import DEFAULT_PR_RIDS, RIDS, classify, select_rids, toolchain_spikes


ROOT = Path(__file__).resolve().parents[1]


class ClassifyChangesTests(unittest.TestCase):
    def test_selects_defaults_only_for_reviewed_low_risk_paths(self):
        self.assertEqual(DEFAULT_PR_RIDS, select_rids([
            "src/Galaxy.Base/Ids/IdTable.gs", "docs/adr/example.md",
            "test/Galaxy.Base.Tests/FeatureFlagCatalogTests.gs",
            "src/Galaxy.Runtime.Core/Agent/ContinuationNudge.gs", "schema/api.schema.json",
            "src/Galaxy.Contracts/Generated/NativeRouter.g.gs", "tools/Galaxy.SchemaGen/WireEmitter.gs",
        ], []))
        for path in (
            "src/Galaxy.Base/Network/IByteStream.gs", "src/Galaxy.Base/IO/Atomics.gs",
            "src/Galaxy.Base/Processes/Command.gs", "src/Galaxy.Base/Ids/WindowsToken.gs",
            "src/Galaxy.Base/Ids/NewSubtree/Interop.gs", "src/New/Unmapped.gs",
            "src/Galaxy.Base/Ids/Directory.Config", "src/Galaxy.Base/Ids/Compile.targets",
            "tools/Package/README.md", ".github/workflows/toolchain-checks.yml",
            "ci/arbitrary-data.json", "src/Galaxy.Runtime.Core/Hosting/EmbeddedHostStart.gs",
            "tools/IdentityProbe/Program.gs", "test/Galaxy.Base.Tests/StandaloneTcpTests.gs",
            "schema/subtree/unknown.json",
        ):
            with self.subTest(path=path):
                self.assertEqual(RIDS, select_rids(["src/Galaxy.Base/Ids/IdTable.gs", path], []))
        self.assertEqual(RIDS, select_rids([], []))
        self.assertEqual(DEFAULT_PR_RIDS, select_rids(["ci/project-graph.json"], []))

    def test_docs_and_exact_maintainer_labels(self):
        docs = ["docs/adr/example.md", "README.md"]
        self.assertEqual((), select_rids(docs, ["ci:unknown", "CI:full", "ci:osx-arm64-extra", "ci:osx-x64"]))
        self.assertEqual(("linux-x64", "linux-musl-arm64", "osx-arm64", "win-x64", "win-arm64"),
                         select_rids(docs, ["ci:win-arm64", "ci:osx-arm64", "ci:win-x64"]))
        self.assertEqual(RIDS, select_rids(docs, ["ci:full"]))

    def test_workflow_uses_base_policy_and_reads_both_sides_of_changed_paths(self):
        classifier = Path(classify_changes.__file__).resolve()
        workflow = (classifier.parents[1] / ".github/workflows/ci.yml").read_text()
        step = workflow.split("      - name: Classify PR paths with base policy\n", 1)[1]
        script = dedent(step.split("        run: |\n", 1)[1].split("\n      - name:", 1)[0])
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)

            def git(*args):
                return subprocess.check_output(["git", *args], cwd=root, text=True).strip()

            def commit():
                git("add", ".")
                git("-c", "user.name=Test", "-c", "user.email=test@example.com",
                    "-c", "commit.gpgsign=false", "commit", "-qm", "test")
                return git("rev-parse", "HEAD")

            git("init", "-q")
            (root / "ci").mkdir()
            for name in ("classify_changes.py", "rid-change-map.json", "checkpoint_p02.py"):
                (root / "ci" / name).write_bytes((classifier.parent / name).read_bytes())
            directory = root / "src/Galaxy.Base/Ids"
            directory.mkdir(parents=True)
            gated = directory / "IdTable.gs"
            gated.write_text("example before\n")
            risky = root / "unknown.gs"
            risky.write_text("test bytes\n")
            base = commit()
            gated.write_text("example\n")
            untagged = commit()
            risky.rename(directory / "Moved.gs")
            renamed = commit()
            gated.write_text("example edit\n")
            head = commit()
            event = root / ".git/event.json"
            event.write_text('{"pull_request":{"labels":[{"name":"ci:osx-arm64"}]}}')
            output = root / ".git/plan-output"

            def plan(before, after):
                output.write_text("")
                subprocess.run(["bash", "-eo", "pipefail", "-c", script], cwd=root, check=True, env={
                    **os.environ, "GITHUB_EVENT_NAME": "pull_request", "GITHUB_WORKSPACE": str(root),
                    "BASE_SHA": before, "HEAD_SHA": after,
                    "GITHUB_EVENT_PATH": str(event), "GITHUB_OUTPUT": str(output),
                }, capture_output=True, timeout=30)
                git("worktree", "remove", ".ci-base-policy")
                results = dict(line.split("=", 1) for line in output.read_text().splitlines())
                self.assertEqual(before, results["plan_base_sha"])
                return results

            for before, after, expected in (
                (base, untagged, ("linux-x64", "linux-musl-arm64", "osx-arm64", "win-x64")),
                (untagged, renamed, RIDS),
                (renamed, head, ("linux-x64", "linux-musl-arm64", "osx-arm64", "win-x64")),
            ):
                self.assertEqual(list(expected), json.loads(plan(before, after)["selected_rids"]))

            (root / "ci/classify_changes.py").write_text('raise RuntimeError("head policy must not run")\n')
            (root / "ci/rid-change-map.json").write_text("{}\n")
            self.assertEqual(list(RIDS), json.loads(plan(head, commit())["selected_rids"]))

            # Reset the source and policy to the baseline before testing an unrelated docs-only commit.
            git("restore", "--source", head, "--", "ci")
            event.write_text('{"pull_request":{"labels":[]}}')
            (root / "README.md").write_text("docs\n")
            result = plan(head, commit())
            self.assertEqual("[]", result["selected_rids"])
            self.assertEqual("true", result["docs_only"])

            notice = root / "spikes/S9-quickjs/native/UPSTREAM.md"
            source_in_docs = root / "docs/runtime/Example.gs"
            for path in (notice, source_in_docs):
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text("build input\n")
            inputs = commit()
            notice.rename(root / "docs/runtime/QuickJsExample.md")
            renamed_notice = commit()
            source_in_docs.unlink()
            for before, after in ((inputs, renamed_notice), (renamed_notice, commit())):
                result = plan(before, after)
                self.assertEqual(list(RIDS), json.loads(result["selected_rids"]))
                self.assertEqual("false", result["docs_only"])

            git("checkout", "--detach", renamed)
            map_path = root / "ci/rid-change-map.json"
            policy = json.loads(map_path.read_text())
            policy["reduced"].remove("src/Galaxy.Base/Ids/IdTable.gs")
            map_path.write_text(json.dumps(policy))
            self.assertEqual(list(RIDS), json.loads(plan(commit(), head)["selected_rids"]))

    def test_committed_portable_paths_pass_required_audit(self):
        failures = check_allowlist(ROOT, classify_changes.load_rid_map(classify_changes.RID_MAP))
        self.assertFalse(failures, "\n".join(failures))

    def test_review_paths_remain_full_even_for_edits_far_from_platform_constructs(self):
        for path in (
            "src/Galaxy.Runtime.Core/Network/ProviderHttpClient.gs",
            "src/Galaxy.Runtime.Core/Network/EngineFetch.gs",
            "src/Galaxy.Runtime.Core/Network/FetchStream.gs",
            "src/Galaxy.Runtime.Core/PromptPreparation/SessionPromptInputs.gs",
            "src/Galaxy.Runtime.Core/Providers/ProviderDispatcher.gs",
            "src/Galaxy.Base/Tools/BuiltinToolPlan.gs",
            "src/Galaxy.Runtime.Core/Logging/ProcessLogging.gs",
            "src/Galaxy.Runtime.Replay/ReplayJson.gs",
            "src/Galaxy.Runtime.Replay/ReplayNormalizationState.gs",
            "src/Galaxy.Runtime.Replay/ReplayPathTokens.gs",
        ):
            with self.subTest(path=path):
                self.assertTrue((ROOT / path).is_file())
                self.assertEqual(RIDS, select_rids([path], [], lambda _: False))
                self.assertTrue(findings(path, (ROOT / path).read_text()))

    def test_audit_rejects_host_mechanisms_added_to_an_allowlisted_file(self):
        path = "src/Galaxy.Base/Ids/IdTable.gs"
        mapping = classify_changes.load_rid_map(classify_changes.RID_MAP)
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / path).parent.mkdir(parents=True)
            for text in ('request.HeadersTimeoutOnly = true',
                         'let result = await body.ReadAsync(buffer, linked.Token)',
                         'Environment.GetEnvironmentVariable("USERPROFILE")',
                         'RuntimeInformation.RuntimeIdentifier',
                         'facts.IsWindows', 'Environment.NewLine',
                         'Path\n   .GetFullPath(input)', 'File.SetUnixFileMode(path, mode)',
                         '@DllImport("kernel32")', 'let client = Socket(address)'):
                with self.subTest(text=text):
                    (root / path).write_text(text)
                    self.assertTrue(check_allowlist(root, {**mapping, "reduced": [path]}))

    def test_only_pinned_version_bumps_and_reviewed_links_can_reduce(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)

            def git(*args):
                return subprocess.check_output(["git", "-C", root, *args], text=True).strip()

            def commit():
                git("add", ".")
                git("-c", "user.name=Test", "-c", "user.email=test@example.com",
                    "-c", "commit.gpgsign=false", "commit", "-qm", "test")
                return git("rev-parse", "HEAD")

            git("init", "-q")
            project = "src/Galaxy.Runtime.Core/Galaxy.Runtime.Core.gsproj"
            graph = "ci/project-graph.json"
            shared = "src/Shared/JsonNesting.gs"
            windows = "src/Shared/WindowsProcessStructures.gs"
            for path in (project, graph, shared):
                (root / path).parent.mkdir(parents=True)
            for path in (shared, windows):
                (root / path).write_bytes((ROOT / path).read_bytes())
            (root / graph).write_text("{}")
            xml = '<Project Sdk="Example"><ItemGroup>{}</ItemGroup></Project>'
            initial = '<PackageReference Include="Example" Version="1.2.3" />'
            (root / project).write_text(xml.format(initial))
            base = commit()
            (root / graph).write_text('{"reported-entry":"System.Net.Sockets.Socket"}')
            bumped = initial.replace("1.2.3", "1.2.4")
            link = '<Compile Include="../Shared/JsonNesting.gs" Link="JsonNesting.gs" />'
            reference = '<ProjectReference Include="../Galaxy.Runtime.Replay/Galaxy.Runtime.Replay.gsproj" />'
            native_link = ('<Compile Include="../Shared/WindowsProcessStructures.gs" '
                           'Link="Processes/WindowsProcessStructures.gs" />')

            def plan(before, after):
                paths = classify_changes.decode_diff(subprocess.check_output(
                    ["git", "-C", root, "diff", "--name-only", "-z", before, after]))
                return select_rids(paths, [], lambda paths: classify_changes.git_requires_full(
                    before, after, paths, cwd=root))

            for allowed in (bumped, initial + link, bumped + link):
                (root / project).write_text(xml.format(allowed))
                self.assertEqual(DEFAULT_PR_RIDS, plan(base, commit()))
            (root / project).write_text(xml.format(initial.replace("Version=", "VersionOverride=")))
            override_base = commit()
            (root / project).write_text(xml.format(bumped.replace("Version=", "VersionOverride=")))
            self.assertEqual(DEFAULT_PR_RIDS, plan(override_base, commit()))
            for rejected in (
                initial + native_link, bumped + reference,
                bumped + '<PackageReference Include="Other" Version="1.2.3" />',
                initial.replace("1.2.3", "1.2.2"), initial.replace("Example", "Other"),
                initial + link.replace("Link=", 'Condition="true" Link='),
                initial + link.replace('../Shared/', '../Shared/../Shared/'),
                initial + link.replace('Link="JsonNesting.gs"', 'Link="Windows.gs"'),
                initial + link + link,
            ):
                with self.subTest(rejected=rejected):
                    (root / project).write_text(xml.format(rejected))
                    self.assertEqual(RIDS, plan(base, commit()))
            (root / project).unlink()
            self.assertEqual(RIDS, plan(base, commit()))
            (root / project).write_text(xml.format(initial + link))
            (root / shared).unlink()
            missing = commit()
            self.assertEqual(RIDS, plan(base, missing))
            (root / shared).symlink_to("WindowsProcessStructures.gs")
            self.assertEqual(RIDS, plan(base, commit()))
            (root / graph).unlink()
            (root / graph).symlink_to("arbitrary-data.json")
            symlink = commit()
            self.assertEqual(RIDS, plan(symlink + "^", symlink))

    def test_required_markdown_fixture_deletion_runs_tests_without_publishing(self):
        # A deletion is reported by git diff --name-only as the fixture's path.
        self.assertEqual((True, False, False), classify(["test/Fixtures/Architecture/missing-r3.md"]))

    def test_publish_only_probe_fixture_change_publishes(self):
        for path in ["test/Fixtures/ConnectionTokenProbe/Program.gs",
                     "test/Fixtures/ConnectionTokenProbe/ConnectionTokenProbe.gsproj"]:
            with self.subTest(path=path):
                self.assertEqual((True, True, False), classify([path]))

    def test_ordinary_docs_only_change_does_not_run_tests_or_publish(self):
        self.assertEqual((False, False, False), classify(["README.md", "docs/adr/README.md", "schema/README.md"]))

    def test_only_known_markdown_documentation_can_skip_product_checks(self):
        for path in ("docs/runtime/Example.gs", "docs/checkpoints/report.json",
                     "docs/sdk/connections.md", "spikes/S9-quickjs/native/UPSTREAM.md",
                     "docs/new/README.md", "docs/runtime/native/README.md",
                     "docs/runtime/NOTICE.md", "src/Galaxy.Sdk/README.md", "ci/runners.md",
                     ".github/pull_request_template.md", "test/Fixtures/Architecture/missing-r3.md"):
            with self.subTest(path=path):
                self.assertTrue(classify([path])[0])
                self.assertEqual(RIDS, select_rids([path], []))

    def test_catalog_metadata_only_change_runs_tests_without_publishing(self):
        for path in ["strings/strings.index.json", "strings/strings.map.json",
                     "strings/pending-ids.txt", "strings/literal-lint-allowlist.txt"]:
            with self.subTest(path=path):
                self.assertEqual((True, False, False), classify([path]))

    def test_wire_paths_select_wire_and_its_product_build(self):
        for path in ("conformance/coverage/P03.40.json", "conformance/spec-tables/P03.40.json",
                     "schema/protocol-version.json", "src/Galaxy.Sdk/Rpc/Transport.gs",
                     "src/Galaxy.Sdk.Other/Connection.gs"):
            with self.subTest(path=path):
                product, _, wire = classify([path])
                self.assertTrue(product and wire)
        self.assertFalse(classify(["src/Galaxy.Base/Protocol/FrameCodec.gs"])[2])

    def test_spike_edits_select_only_uncovered_checks_and_sidecar_dependents(self):
        self.assertEqual([], toolchain_spikes(["spikes/S1-transport/readme.md", "spikes/S2-json/Test.gs"]))
        self.assertEqual(["S5", "S9", "S11"], toolchain_spikes([
            "spikes/S5-keychain/Test.gs", "spikes/S9-quickjs/native/wrapper.c",
        ]))
        self.assertEqual(["S11"], toolchain_spikes(["spikes/S7-build-form/measure.py"]))
        self.assertEqual({"S3", "S4", "S5", "S6", "S8", "S9", "S10", "S11"},
                         set(toolchain_spikes(["Directory.Build.targets"])))
