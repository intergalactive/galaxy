import unittest

from classify_changes import classify


class ClassifyChangesTests(unittest.TestCase):
    def test_required_markdown_fixture_deletion_runs_tests_without_publishing(self):
        # A deletion is reported by git diff --name-only as the fixture's path.
        self.assertEqual((True, False), classify(["test/Fixtures/Architecture/missing-r3.md"]))

    def test_publish_only_probe_fixture_change_publishes(self):
        for path in ["test/Fixtures/ConnectionTokenProbe/Program.gs",
                     "test/Fixtures/ConnectionTokenProbe/ConnectionTokenProbe.gsproj"]:
            with self.subTest(path=path):
                self.assertEqual((True, True), classify([path]))

    def test_ordinary_docs_only_change_does_not_run_tests_or_publish(self):
        self.assertEqual((False, False), classify(["README.md", "docs/adr/README.md"]))

    def test_catalog_metadata_only_change_runs_tests_without_publishing(self):
        for path in ["strings/strings.index.json", "strings/strings.map.json",
                     "strings/pending-ids.txt", "strings/literal-lint-allowlist.txt"]:
            with self.subTest(path=path):
                self.assertEqual((True, False), classify([path]))
