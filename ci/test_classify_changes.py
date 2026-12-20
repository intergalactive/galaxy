import unittest

from classify_changes import classify, toolchain_spikes


class ClassifyChangesTests(unittest.TestCase):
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
