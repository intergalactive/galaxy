from collections import Counter
import os
from pathlib import Path
import shutil
import subprocess
import sys
from tempfile import TemporaryDirectory
from textwrap import dedent
import unittest
from xml.etree import ElementTree

from classify_changes import DEFAULT_PR_RIDS, RIDS, select_rids
from clean_build_policy import linux_once
from verify_test_tiers import CLEAN_BUILD_TESTS, ROOT, SELECTION, pr_retained_cases, require_parity, write_selection


class TestTierParity(unittest.TestCase):
    def setUp(self):
        base, schema = self.assemblies = [Path("Base.Tests.dll"), Path("Galaxy.SchemaGen.Tests.dll")]
        self.clean = Counter(((base, "clean-base", CLEAN_BUILD_TESTS[0]),
                              (schema, "clean-schema", CLEAN_BUILD_TESTS[1])))
        self.secondary = Counter(((base, "theory-0", "Base.Tests.UntaggedTheory"),
                                  (base, "theory-1", "Base.Tests.UntaggedTheory")))
        self.full = self.clean + self.secondary

    def test_untagged_theory_rows_must_survive_with_their_ids(self):
        require_parity(self.full, self.clean, self.secondary, self.assemblies)
        dropped = self.secondary - Counter([next(iter(self.secondary))])
        with self.assertRaisesRegex(ValueError, "not a complete, disjoint partition"):
            require_parity(self.full, self.clean, dropped, self.assemblies)

    def test_new_case_cannot_move_to_clean_build_partition(self):
        new = Counter([(self.assemblies[0], "new-case", "Base.Tests.NewProof")])
        with self.assertRaisesRegex(ValueError, "exactly the two reviewed tests"):
            require_parity(self.full + new, self.clean + new, self.secondary, self.assemblies)

    def test_pr_partition_retains_untagged_proofs_and_theory_rows(self):
        schema = self.assemblies[1]
        schema_proof = Counter([(schema, "native", "Schema.Tests.NativeProbe")])
        portable = Counter([(schema, "managed", "Schema.Tests.ManagedProbe")])
        full = self.full + schema_proof + portable
        assemblies = self.assemblies
        self.assertEqual(full - portable, pr_retained_cases(full, portable, Counter(), assemblies))
        self.assertEqual(self.secondary + schema_proof, pr_retained_cases(full, portable, self.clean, assemblies))
        with self.assertRaisesRegex(ValueError, "retain tests in every"):
            pr_retained_cases(full, portable + schema_proof, self.clean, assemblies)
        with self.assertRaisesRegex(ValueError, "reviewed assembly"):
            pr_retained_cases(full, self.secondary, Counter(), assemblies)
        with self.assertRaisesRegex(ValueError, "not a disjoint subset"):
            pr_retained_cases(full, portable + Counter([next(case for case in self.clean if case[0] == schema)]),
                              self.clean, assemblies)


@unittest.skipUnless(shutil.which("bash"), "Bash unavailable")
class TestTierExecution(unittest.TestCase):
    def setUp(self):
        scratch = ROOT / "out"
        scratch.mkdir(exist_ok=True)
        self.work = Path(self.enterContext(TemporaryDirectory(dir=scratch)))
        (self.work / "ci").mkdir()
        (self.work / "out").mkdir()
        shutil.copy(ROOT / "ci/verify_test_tiers.py", self.work / "ci")
        result_dir = self.work / "test/Project/TestResults"
        result_dir.mkdir(parents=True)
        self.report = result_dir / "tier.trx"
        workflow = (ROOT / ".github/workflows/ci-target.yml").read_text()
        step = workflow.split("      - name: Clean-build tier (", 1)[1]
        self.marker = dedent(step.split("        run: |\n", 1)[1].split("\n      - name:", 1)[0])

    def run_marker(self, tier, selected, rows, deferred=(), clean_tier=None):
        write_selection(self.work / SELECTION, tier, Counter(selected), deferred)
        run = ElementTree.Element("TestRun", xmlns="http://microsoft.com/schemas/VisualStudio/TeamTest/2010")
        definitions = ElementTree.SubElement(run, "TestDefinitions")
        results = ElementTree.SubElement(run, "Results")
        for source, test_id, name in dict.fromkeys(key for key, _, _ in rows):
            unit = ElementTree.SubElement(definitions, "UnitTest", id=test_id)
            cls, method = name.rsplit(".", 1)
            ElementTree.SubElement(unit, "TestMethod", codeBase=f"C:\\build\\{source}", className=cls, name=method)
        for (_, test_id, _), outcome, reason in rows:
            result = ElementTree.SubElement(results, "UnitTestResult", testId=test_id, outcome=outcome)
            if reason:
                output = ElementTree.SubElement(result, "Output")
                error = ElementTree.SubElement(output, "ErrorInfo")
                ElementTree.SubElement(error, "Message").text = reason
        ElementTree.ElementTree(run).write(self.report)
        return subprocess.run(["bash", "-e", "-c", self.marker], cwd=self.work, capture_output=True,
                              text=True, timeout=30, env=dict(os.environ, PYTHON=sys.executable,
                                                            CI_CLEAN_BUILD_TIER=clean_tier or tier,
                                                            CI_TEST_EXECUTION_TIER=tier if clean_tier else ""))

    def test_linux_marker_requires_both_proofs_to_pass(self):
        first, second = selected = [("Base.dll", "base", CLEAN_BUILD_TESTS[0]),
                                    ("Schema.dll", "schema", CLEAN_BUILD_TESTS[1])]
        for outcome, reason in (("Passed", ""), ("NotExecuted", ""), ("Skipped", "fixture skip"),
                                ("NotExecuted", "xUnit skip reason"), (None, "")):
            with self.subTest(outcome=outcome, reason=reason):
                rows = [(first, "Passed", "")] + ([(second, outcome, reason)] if outcome else [])
                result = self.run_marker("linux-proof", selected, rows)
                self.assertEqual(outcome == "Passed", result.returncode == 0, result.stderr)
                if outcome != "Passed":
                    self.assertIn(CLEAN_BUILD_TESTS[1], result.stderr)

    def test_secondary_requires_every_selected_case_and_accepts_explicit_skips_and_deferred_rows(self):
        skip = ("Base.dll", "skip", "Base.Tests.PlatformOnly")
        theory = ("Base.dll", "theory", "Base.Tests.Delayed")
        row1 = ("Base.dll", "row1", "Base.Tests.Eager")
        row2 = ("Base.dll", "row2", "Base.Tests.Eager")
        selected = [skip, theory, row1, row2]
        rows = [(skip, "NotExecuted", "Requires another OS"), (theory, "Passed", ""),
                (theory, "Passed", ""), (row1, "Passed", ""), (row2, "Passed", "")]
        self.assertEqual(0, self.run_marker("secondary", selected, rows, [theory]).returncode)
        for changed, missing in ((rows[:-1], "row2"), ([rows[0], *rows[3:]], "theory"),
                                 ([(skip, "NotExecuted", ""), *rows[1:]], "PlatformOnly"),
                                 ([*rows, (("Base.dll", "excluded", CLEAN_BUILD_TESTS[0]), "Passed", "")],
                                  "Unexpected secondary")):
            with self.subTest(missing=missing):
                result = self.run_marker("secondary", selected, changed, [theory])
                self.assertNotEqual(0, result.returncode)
                self.assertIn(missing, result.stderr)

    def test_full_clean_build_marker_still_rejects_missing_pr_per_rid_results(self):
        proof = ("Galaxy.SchemaGen.Tests.dll", "proof", "Galaxy.SchemaGen.Tests.Probe.Native")
        self.assertEqual(0, self.run_marker("pr-per-rid", [proof], [(proof, "Passed", "")],
                                           clean_tier="full").returncode)
        missing = self.run_marker("pr-per-rid", [proof], [], clean_tier="full")
        self.assertNotEqual(0, missing.returncode)
        self.assertIn("Native", missing.stderr)


class CleanBuildPolicyTests(unittest.TestCase):
    def decide(self, **overrides):
        valid = dict(enabled="true", event="pull_request", reason="pr-verified-reduced",
                     selected=list(DEFAULT_PR_RIDS), labels=[], full_requested=False)
        return linux_once(**(valid | overrides))

    def test_only_explicit_opt_in_and_base_verified_three_leg_pr_can_defer(self):
        self.assertTrue(self.decide(labels=["bug", "P2"]))
        for overrides in (
            {"enabled": ""}, {"enabled": "false"}, {"reason": "pr-fallback"},
            {"reason": "pr-verified-full", "selected": list(RIDS)},
            {"reason": "pr-verified-docs", "selected": []},
            {"selected": [*DEFAULT_PR_RIDS, "osx-arm64"]},
            {"selected": ["linux-x64", "win-x64", "win-x64"]},
            {"labels": ["ci:full"]}, {"labels": ["ci:linux-x64"]}, {"full_requested": True},
        ):
            with self.subTest(overrides=overrides):
                self.assertFalse(self.decide(**overrides))

    def test_non_pr_events_and_platform_or_toolchain_risk_keep_full_coverage(self):
        for event in ("push", "merge_group", "schedule", "workflow_dispatch", "workflow_call"):
            with self.subTest(event=event):
                self.assertFalse(self.decide(event=event))
        for paths, platform in ((["global.json"], False),
                                (["src/Galaxy.Base/Ids/IdTable.gs"], True)):
            with self.subTest(paths=paths):
                selected = list(select_rids(paths, [], lambda _: platform))
                self.assertEqual(list(RIDS), selected)
                self.assertFalse(self.decide(selected=selected))
