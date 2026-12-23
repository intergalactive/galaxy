import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

import classify_changes
from classify_changes import DEFAULT_PR_RIDS, RIDS, classify, expected_rids, select_rids, toolchain_spikes


class ClassifyChangesTests(unittest.TestCase):
    def test_selects_defaults_only_for_reviewed_low_risk_paths(self):
        self.assertEqual(DEFAULT_PR_RIDS, select_rids([
            "src/Galaxy.Base/Ids/IdTable.gs", "docs/adr/example.md",
            "test/Galaxy.Base.Tests/FeatureFlagCatalogTests.gs",
        ], []))
        for path in (
            "src/Galaxy.Base/Network/IByteStream.gs", "src/Galaxy.Base/IO/Atomics.gs",
            "src/Galaxy.Base/Processes/Command.gs", "src/Galaxy.Base/Ids/WindowsToken.gs",
            "src/Galaxy.Base/Ids/NewSubtree/Interop.gs", "src/New/Unmapped.gs",
            "src/Galaxy.Base/Ids/Directory.Config", "src/Galaxy.Base/Ids/Compile.targets",
            "tools/Package/README.md", ".github/workflows/toolchain-checks.yml",
        ):
            with self.subTest(path=path):
                self.assertEqual(RIDS, select_rids(["src/Galaxy.Base/Ids/IdTable.gs", path], []))
        self.assertEqual(RIDS, select_rids([], []))

    def test_docs_and_exact_maintainer_labels(self):
        docs = ["docs/adr/example.md", "README.md"]
        self.assertEqual((), select_rids(docs, ["ci:unknown", "CI:full", "ci:osx-arm64-extra"]))
        self.assertEqual(("linux-x64", "linux-musl-arm64", "osx-arm64", "win-x64", "win-arm64"),
                         select_rids(docs, ["ci:win-arm64", "ci:osx-arm64", "ci:win-x64"]))
        self.assertEqual(RIDS, select_rids(docs, ["ci:full"]))

    def test_gate_expects_full_coverage_outside_prs_or_after_classifier_failure(self):
        subset = json.dumps(DEFAULT_PR_RIDS)
        self.assertEqual(DEFAULT_PR_RIDS, expected_rids("pull_request", subset))
        self.assertEqual(RIDS, expected_rids("pull_request", ""))
        for event in ("merge_group", "push", "workflow_dispatch", "schedule"):
            self.assertEqual(RIDS, expected_rids(event, subset))
        with self.assertRaises(ValueError):
            expected_rids("pull_request", '["linux-x64"]')

    def test_diff_includes_rename_sources_and_removed_platform_tags(self):
        classifier = Path(classify_changes.__file__).resolve()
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
            directory = root / "src/Galaxy.Base/Ids"
            directory.mkdir(parents=True)
            gated = directory / "IdTable.gs"
            gated.write_text("@OsFact(TestOs.MacOS, \"example\")\n")
            risky = root / "unknown.gs"
            risky.write_text("test bytes\n")
            base = commit()
            gated.write_text("example\n")
            untagged = commit()
            risky.rename(directory / "Moved.gs")
            renamed = commit()
            gated.write_text("example edit\n")
            head = commit()
            event = root / "event.json"
            event.write_text('{"pull_request":{"labels":[{"name":"ci:osx-x64"}]}}')
            output = root / "output"
            for before, after, expected in (
                (base, untagged, RIDS), (untagged, renamed, RIDS),
                (renamed, head, ("linux-x64", "linux-musl-arm64", "osx-x64", "win-x64")),
            ):
                output.write_text("")
                subprocess.run([sys.executable, classifier], cwd=root, check=True, env={
                    **os.environ, "GITHUB_EVENT_NAME": "pull_request",
                    "BASE_SHA": before, "HEAD_SHA": after,
                    "GITHUB_EVENT_PATH": str(event), "GITHUB_OUTPUT": str(output),
                })
                results = dict(line.split("=", 1) for line in output.read_text().splitlines())
                self.assertEqual(list(expected), json.loads(results["selected_rids"]))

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

    def test_catalog_metadata_only_change_runs_tests_without_publishing(self):
        for path in ["strings/strings.index.json", "strings/strings.map.json",
                     "strings/pending-ids.txt", "strings/literal-lint-allowlist.txt"]:
            with self.subTest(path=path):
                self.assertEqual((True, False, False), classify([path]))

    def test_wire_paths_select_wire_and_its_product_build(self):
        for path in ("conformance/coverage.json", "schema/protocol-version.json", "src/Galaxy.Sdk/Rpc/Transport.gs",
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
