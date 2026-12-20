import json
from pathlib import Path
import unittest
from unittest.mock import patch

from report_scheduled_failure import collect, fingerprint, plan


FIXTURE = Path(__file__).parent / "fixtures" / "scheduled_failure.json"


class ScheduledFailureTests(unittest.TestCase):
    def setUp(self):
        data = json.loads(FIXTURE.read_text())
        self.run_data, self.jobs, self.logs, self.previous_jobs = (
            data["run"], data["jobs"], data["logs"], data["previous_jobs"],
        )

    def report(self, issues=(), ref="refs/heads/main"):
        return plan(self.run_data, self.jobs, self.logs, self.previous_jobs, issues, ref)

    def test_regression_creates_one_p0_issue_with_context(self):
        self.logs["13"] = self.logs["13"].replace("##[error]Fixture", "\x1b[31m##[error]Fixture\x1b[0m")
        summary, [(path, payload)] = self.report()
        self.assertEqual("issues", path)
        self.assertEqual(["scheduled-failure", "bug", "P0"], payload["labels"])
        self.assertIn("Fixture exited with status 17 at line 210", summary)
        for text in ("Benchmarks", "linux-x64", "/runs/400", "benchmark cleanup"):
            self.assertIn(text, payload["body"])
        self.assertNotIn("\x1b", payload["body"])
        self.assertRegex(payload["body"], r"<!-- galaxy-sched-fp:[a-f0-9]{40} -->")

    def test_priority_uses_matching_job_in_mixed_previous_run(self):
        self.jobs[1]["conclusion"] = "failure"
        self.jobs.append({"id": 15, "name": "Run benchmarks / macOS", "conclusion": "failure"})
        _, writes = self.report()
        self.assertEqual(
            [("Benchmarks: Run benchmarks / linux-x64 failed", "P0"),
             ("Benchmarks: Run benchmarks / win-x64 failed", "P1"),
             ("Benchmarks: Run benchmarks / macOS failed", "P1")],
            [(payload["title"], payload["labels"][-1]) for _, payload in writes],
        )

    def test_no_previous_run_defaults_to_p1(self):
        self.previous_jobs = []
        self.assertEqual("P1", self.report()[1][0][1]["labels"][-1])

    def test_priority_matches_job_before_it_moved_to_a_reusable_workflow(self):
        self.jobs[0]["name"] = "Run benchmarks / linux-x64 (report only)"
        self.previous_jobs = [{"name": "linux-x64 (report only)", "conclusion": "success"}]
        _, [(_, payload)] = self.report()
        self.assertEqual("P0", payload["labels"][-1])
        self.assertIn(self.jobs[0]["name"], payload["body"])

    def test_priority_does_not_match_an_ambiguous_reusable_job(self):
        self.jobs[0]["name"] = "New caller / linux-x64"
        self.previous_jobs = [
            {"name": "First caller / linux-x64", "conclusion": "success"},
            {"name": "Second caller / linux-x64", "conclusion": "failure"},
        ]
        self.assertEqual("P1", self.report()[1][0][1]["labels"][-1])

    def test_distinct_tool_diagnostics_with_same_runner_exit_have_distinct_fingerprints(self):
        markers = set()
        for diagnostic in ("galaxy-bench: fixture quit before handshake", "galaxy-bench: invalid report header",
                           "galaxy-stringcatalog: unknown string key"):
            with self.subTest(diagnostic=diagnostic):
                self.logs["13"] = (
                    "dotnet-install: Downloading SDK\n"
                    "another-tool: setup complete\n"
                    f"{diagnostic}\n##[error]Process completed with exit code 1."
                )
                _, [(_, payload)] = self.report()
                self.assertIn(f"First error:\n\n    {diagnostic}\n", payload["body"])
                markers.add(payload["body"].splitlines()[0])
        self.assertEqual(3, len(markers))

    def test_fallback_ignores_installer_and_progress_output_before_error(self):
        self.logs["13"] = ("##[error]dotnet-install: download failed; retrying\n"
                           "Download progress: previous attempt failed\n"
                           "another-tool: setup complete\n"
                           "FAIL: report file was not created\n")
        _, [(_, payload)] = self.report()
        self.assertIn("First error:\n\n    FAIL: report file was not created\n", payload["body"])

    def test_spikecheck_fingerprints_use_errors_instead_of_the_summary(self):
        headline = "galaxy-spikecheck: runners='./ci/runners.md', verdicts=11, results=8, errors=1."
        markers = set()
        for error in ("[ERROR] Missing verdict for linux-x64", "[ERROR] Unknown owner in verdict"):
            with self.subTest(error=error):
                self.logs["13"] = f"{headline}\n  {error}\n##[error]Process completed with exit code 1."
                _, [(_, payload)] = self.report()
                self.assertIn(f"First error:\n\n    {error}\n", payload["body"])
                markers.add(payload["body"].splitlines()[0])
        self.assertEqual(2, len(markers))

    def test_marked_tool_error_beats_generic_error_and_summary(self):
        diagnostic = "galaxy-spikecheck: failed to load runner record"
        self.logs["13"] = (
            "galaxy-spikecheck: runners='failed attempt/ci/runners.md', verdicts=0, results=0, errors=1.\n"
            "[ERROR] Unable to validate inputs\n"
            f"{diagnostic}\n"
        )
        _, [(_, payload)] = self.report()
        self.assertIn(f"First error:\n\n    {diagnostic}\n", payload["body"])

    def test_deduplicates_changed_numbers_without_modifying_existing_labels(self):
        issue = self.report()[1][0][1] | {"number": 78}
        self.previous_jobs = []
        self.logs["13"] = self.logs["13"].replace("status 17 at line 210", "status 3 at line 85")
        _, [(path, payload)] = self.report(issues=[issue | {"pull_request": {}}, issue])
        self.assertEqual("issues/78/comments", path)
        self.assertEqual({"body"}, set(payload))
        self.assertTrue(payload["body"].startswith("Still failing."))
        self.assertIn("linux-x64", payload["body"])
        self.assertIn("/runs/400", payload["body"])
        self.assertNotEqual(fingerprint("Benchmarks", "Linux", "error CS1001 at 123"),
                            fingerprint("Benchmarks", "Linux", "error CS1002 at 123"))

    def test_non_main_wrong_event_and_cancellation_never_write(self):
        self.assertEqual([], self.report(ref="refs/heads/change")[1])
        self.run_data["event"] = "pull_request"
        self.assertEqual([], self.report()[1])
        self.run_data["event"] = "schedule"
        self.run_data["conclusion"] = "cancelled"
        summary, writes = self.report()
        self.assertIn("cancelled", summary)
        self.assertEqual([], writes)

    def test_generic_runner_exit_falls_back_to_failed_step(self):
        self.logs["15"] = "##[error]Process completed with exit code 1."
        self.jobs.append({"id": 15, "name": "Run benchmarks / macOS", "conclusion": "timed_out",
                          "steps": [{"name": "Run fixture", "conclusion": "failure"}]})
        _, writes = self.report()
        self.assertEqual(2, len(writes))
        self.assertIn("Step failed: Run fixture", writes[1][1]["body"])

    def test_live_collection_reports_timed_out_job_despite_cancelled_sibling(self):
        self.run_data["conclusion"] = "failure"
        self.run_data["event"] = "schedule"
        self.jobs[0]["conclusion"] = "timed_out"
        self.jobs[1]["conclusion"] = "cancelled"
        previous = {"id": 300, "run_number": 8, "event": "schedule", "head_branch": "main",
                    "status": "completed", "conclusion": "failure"}
        history = [
            previous | {"id": 500, "run_number": 13},
            previous | {"run_number": 11, "event": "workflow_dispatch"},
            previous | {"run_number": 10, "head_branch": "other"},
            previous | {"run_number": 9, "status": "in_progress"},
            previous,
            previous | {"id": 200, "run_number": 7, "conclusion": "success"},
        ]

        def fake_gh(_, path, *args):
            if path == "actions/runs/400":
                return json.dumps(self.run_data | {"workflow_id": 5})
            if path.startswith("actions/runs/400/jobs?"):
                return json.dumps([{"jobs": self.jobs[:1]}, {"jobs": self.jobs[1:]}])
            if path == "actions/jobs/13/logs":
                return self.logs["13"]
            if path.startswith("actions/workflows/5/runs?branch=main&event=schedule&status=completed"):
                return json.dumps([{"workflow_runs": history}])
            if path.startswith("actions/runs/300/jobs?"):
                return json.dumps([{"jobs": self.previous_jobs[:1]}, {"jobs": self.previous_jobs[1:]}])
            if path == "issues?state=open&labels=scheduled-failure&per_page=100":
                return json.dumps([[{"number": 1}], [{"number": 2}]])
            self.fail(f"unexpected request: {path}")

        with patch("report_scheduled_failure.gh", side_effect=fake_gh):
            run, jobs, logs, previous_jobs, issues = collect("example/galaxy", 400, "refs/heads/main")
        self.assertEqual(self.jobs, jobs)
        self.assertEqual(self.logs, logs)
        self.assertEqual(self.previous_jobs, previous_jobs)
        self.assertEqual([1, 2], [issue["number"] for issue in issues])
        summary, [(path, payload)] = plan(run, jobs, logs, previous_jobs, issues, "refs/heads/main")
        self.assertEqual("issues", path)
        self.assertEqual(["scheduled-failure", "bug", "P0"], payload["labels"])
        self.assertIn("timed_out", summary)
        self.assertNotIn(self.jobs[1]["name"], summary)
