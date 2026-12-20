import json
from pathlib import Path
import unittest
from unittest.mock import patch

from report_scheduled_failure import collect, fingerprint, plan


FIXTURE = Path(__file__).parent / "fixtures" / "scheduled_failure.json"


class ScheduledFailureTests(unittest.TestCase):
    def setUp(self):
        data = json.loads(FIXTURE.read_text())
        self.run_data, self.jobs, self.logs, self.history = (
            data["run"], data["jobs"], data["logs"], data["history"],
        )

    def report(self, issues=(), ref="refs/heads/main"):
        return plan(self.run_data, self.jobs, self.logs, self.history, issues, ref)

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

    def test_previous_completed_schedule_only_and_no_history_default_to_p1(self):
        old = self.history[0]
        self.history = [
            old | {"run_number": 13},
            old | {"run_number": 11, "event": "workflow_dispatch"},
            old | {"run_number": 10, "head_branch": "other"},
            old | {"run_number": 9, "status": "in_progress"},
            old | {"run_number": 8, "conclusion": "failure"},
            old | {"run_number": 7},
        ]
        self.assertEqual("P1", self.report()[1][0][1]["labels"][-1])
        self.history = []
        self.assertEqual("P1", self.report()[1][0][1]["labels"][-1])

    def test_deduplicates_changed_numbers_without_modifying_existing_labels(self):
        issue = self.report()[1][0][1] | {"number": 78}
        self.history = []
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
        self.jobs[1]["conclusion"] = "cancelled"
        summary, writes = self.report()
        self.assertIn("cancelled", summary)
        self.assertEqual([], writes)

    def test_missing_log_keeps_other_red_jobs_reportable(self):
        self.jobs.append({"id": 15, "name": "Run benchmarks / macOS", "conclusion": "timed_out",
                          "steps": [{"name": "Run fixture", "conclusion": "failure"}]})
        _, writes = self.report()
        self.assertEqual(2, len(writes))
        self.assertIn("Step failed: Run fixture", writes[1][1]["body"])

    def test_live_collection_lists_jobs_and_issues_without_search_index(self):
        def fake_gh(_, path, *args):
            if path == "actions/runs/400":
                return json.dumps(self.run_data | {"workflow_id": 5})
            if path.startswith("actions/runs/400/jobs?"):
                return json.dumps([{"jobs": self.jobs[:1]}, {"jobs": self.jobs[1:]}])
            if path == "actions/jobs/13/logs":
                return self.logs["13"]
            if path.startswith("actions/workflows/5/runs?branch=main&event=schedule&status=completed"):
                return json.dumps([{"workflow_runs": self.history}])
            if path == "issues?state=open&labels=scheduled-failure&per_page=100":
                return json.dumps([[{"number": 1}], [{"number": 2}]])
            self.fail(f"unexpected request: {path}")

        with patch("report_scheduled_failure.gh", side_effect=fake_gh):
            _, jobs, logs, history, issues = collect("example/galaxy", 400, "refs/heads/main")
        self.assertEqual(self.jobs, jobs)
        self.assertEqual(self.logs, logs)
        self.assertEqual(self.history, history)
        self.assertEqual([1, 2], [issue["number"] for issue in issues])
