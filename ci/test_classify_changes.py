import unittest

from classify_changes import classify


class ClassifyChangesTests(unittest.TestCase):
    def test_required_markdown_fixture_deletion_runs_tests_without_publishing(self):
        # A deletion is reported by git diff --name-only as the fixture's path.
        self.assertEqual((True, False), classify(["test/Fixtures/Architecture/missing-r3.md"]))

    def test_ordinary_docs_only_change_does_not_run_tests_or_publish(self):
        self.assertEqual((False, False), classify(["README.md", "docs/adr/README.md"]))
