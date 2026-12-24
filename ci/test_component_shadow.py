import copy
import json
from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

from checkpoint_p02 import RIDS
from compare_component_shadow import REPORT_STEPS, SELECTION_FIELDS, compare, summarize
from component_shadow import ROOT, candidate, expected_reports, plan, platform_risk


GRAPH = json.loads((ROOT / "ci/project-graph.json").read_text())
POLICY = json.loads((ROOT / "ci/component-map.json").read_text())
SDK_ERROR = "src/Galaxy.Sdk/Errors/GalaxyErrors.gs"


class SelectionTests(unittest.TestCase):
    def select(self, paths, labels=(), risk=False, event="pull_request"):
        return candidate(GRAPH, POLICY, paths, labels, lambda _: risk, event)

    def test_sdk_pilot_selects_reverse_consumers_and_forward_build_prerequisites(self):
        chosen = self.select([SDK_ERROR], ["ci:win-arm64"])
        self.assertEqual("reviewed-pilot", chosen["reason"])
        self.assertEqual(["linux-x64", "linux-musl-arm64", "win-x64", "win-arm64"], chosen["rids"])
        self.assertIn("Galaxy.Sdk.Tests", chosen["suites"])
        self.assertEqual("reverse-dependent", chosen["components"]["test/Fixtures/DotnetDriver/DotnetDriver.gsproj"])
        self.assertEqual("build-prerequisite", chosen["components"]["tools/Galaxy.SchemaGen/Galaxy.SchemaGen.gsproj"])
        self.assertEqual("full", chosen["compile"])
        self.assertTrue(chosen["wire"])

    def test_nonreference_inputs_unknowns_and_platform_risk_never_narrow(self):
        for path in ("docs/sdk/connections.md", "docs/runtime/new.gs", "src/Shared/JsonStringCodeUnits.gs",
                     "test/Galaxy.Base.Tests/Protocol/FramingCodecTests.gs", "src/Galaxy.Contracts/Generated/out.gs",
                     "test/Fixtures/Surprise/new.gs", "src/Added/Added.gsproj", "conformance/vectors/example.json"):
            with self.subTest(path=path):
                self.assertEqual(list(RIDS), self.select([SDK_ERROR, path])["rids"])
        self.assertEqual(list(RIDS), self.select([SDK_ERROR], risk=True)["rids"])
        self.assertEqual(list(RIDS), self.select([SDK_ERROR], ["ci:full"])["rids"])
        self.assertEqual(list(RIDS), self.select([SDK_ERROR], event="merge_group")["rids"])
        self.assertEqual([], self.select(["docs/adr/example.md"])["rids"])

    def test_old_blob_and_rename_source_keep_platform_risk(self):
        (ROOT / "artifacts").mkdir(exist_ok=True)
        with TemporaryDirectory(dir=ROOT / "artifacts") as temp:
            path = Path(temp)

            def git(*args):
                return subprocess.check_output(["git", "-C", path, *args], text=True).strip()

            def commit():
                git("add", ".")
                git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
                    "-c", "commit.gpgsign=false", "commit", "-qm", "fixture")
                return git("rev-parse", "HEAD")

            git("init", "-q")
            source = path / SDK_ERROR
            source.parent.mkdir(parents=True)
            source.write_text("let platform = \"musl\"\n")
            base = commit()
            source.write_text("let platform = \"portable\"\n")
            head = commit()
            self.assertTrue(platform_risk(path, base, head, [SDK_ERROR]))
            source.rename(path / "Moved.gs")
            changed = git("diff", "--name-only", "--no-renames", head, commit()).splitlines()
            self.assertEqual(list(RIDS), self.select(changed)["rids"])

    def test_stale_graph_returns_full_without_reading_pr_diff(self):
        base = "1" * 40
        with patch("component_shadow.git", return_value=(base + "\n").encode()) as git, \
             patch("component_shadow.fingerprint", return_value="outdated"):
            result = plan(ROOT, base, "2" * 40, "3" * 40, "pull_request", [])
        self.assertEqual("stale-graph", result["reason"])
        self.assertEqual(list(RIDS), result["rids"])
        self.assertEqual(1, git.call_count)


class ComparisonTests(unittest.TestCase):
    def fixture(self):
        head, checkout = "1" * 40, "2" * 40
        run = {"event": "pull_request", "id": 55, "head_sha": head}
        plan = dict(version=1, event="pull_request", run=55, attempt=1, pr=10, head=head,
                    checkout=checkout, base="3" * 40, merge_base="4" * 40, policy="5" * 64,
                    reason="reviewed-pilot", labels=[], rids=list(RIDS[:3]), suites=["Chosen.Tests"], compile="full",
                    catalog_suites=["Chosen.Tests", "OnFullOnly.Tests"], publish={}, wire=False,
                    reports=expected_reports(RIDS[:3], False),
                    components={"one": "changed-input", "two": "outside-closure"})
        jobs, reports = [], {}
        for rid in RIDS:
            jobs.append({"name": f"Build and test {rid} / {rid} (native)", "conclusion": "success",
                         "run_attempt": 1, "steps": [
                             {"name": step, "conclusion": "success"} for step in REPORT_STEPS.values()]})
            reports[(55, 1, rid)] = {"head_sha": head, "sha": checkout, "tests": {
                "failed": 0, "malformed": 0, "assemblies": [
                    {"report": f"{suite}-results-{rid}", "cases": 1, "passed": 1, "failed": 0, "other": 0}
                    for suite in plan["catalog_suites"]]}}
        jobs.append({"name": "gate", "conclusion": "success"})
        return run, plan, jobs, reports

    def test_reports_missed_failure_on_cut_suite_even_when_selected_rid_runs(self):
        run, plan, jobs, reports = self.fixture()
        rid = RIDS[0]
        jobs[0]["conclusion"] = "failure"
        tests = reports[(55, 1, rid)]["tests"]
        tests["failed"] = 1
        tests["assemblies"][1].update(passed=0, failed=1)
        row = compare(run, 1, plan, jobs, reports)
        self.assertEqual([f"{rid}/OnFullOnly.Tests: 1 failed"], row["missed"])
        self.assertEqual([], row["gaps"])
        self.assertEqual(1, summarize([plan], [row])["missed_failures"])

    def test_zero_cases_stale_missing_reports_and_reused_jobs_are_not_complete(self):
        run, plan, jobs, reports = self.fixture()
        reports[(55, 1, RIDS[0])]["tests"]["assemblies"][0].update(cases=0, passed=0)
        reports[(55, 1, RIDS[1])]["sha"] = "0" * 40
        del reports[(55, 1, RIDS[2])]
        jobs[len(RIDS) - 1]["run_attempt"] = 0
        row = compare(run, 1, plan, jobs, reports)
        self.assertFalse(row["full_matrix"])
        self.assertEqual(4 + 1, len(row["gaps"]))
        self.assertEqual(0, summarize([plan], [row])["complete_full_prs"])
        with self.assertRaisesRegex(ValueError, "identity"):
            compare(run, 2, plan, jobs, reports)
        with self.assertRaisesRegex(ValueError, "invalid"):
            compare(run, 1, {**plan, "rids": [RIDS[0], RIDS[0]]}, jobs, reports)

    def test_full_override_counterfactual_compares_without_changing_label_plan(self):
        run, plan, jobs, reports = self.fixture()
        overridden = {**plan, "reason": "full-label", "labels": ["ci:full"], "rids": list(RIDS),
                      "without_full_label": {key: copy.deepcopy(plan[key]) for key in
                                             SELECTION_FIELDS}}
        row = compare(run, 1, overridden, jobs, reports)
        self.assertTrue(row["counterfactual_full_label"])
        self.assertEqual(plan["rids"], row["candidate_rids"])
        self.assertEqual(1, summarize([overridden, overridden], [row, {**row, "run": 56}])["complete_full_prs"])
        self.assertEqual(list(RIDS), overridden["rids"])
