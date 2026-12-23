import io
import json
import unittest
from unittest.mock import patch
import zipfile

from report_scheduled_failure import nightly_plan


MAIN = "refs/heads/main"
BASE = "https://github.com/example/galaxy"
BOT = {"id": 41898282}


def run(number, attempt=1, **fields):
    return {
        "id": number, "run_number": number, "run_attempt": attempt, "head_branch": "main",
        "workflow_id": 42, "name": "Product CI nightly", "head_sha": f"{number:040x}",
        "html_url": f"{BASE}/actions/runs/{number}", "status": "completed", "event": "schedule",
        "conclusion": "success", **fields,
    }


def job(leg, conclusion, job_id=1, step="Build and test", steps=(), **fields):
    return {
        "id": job_id, "name": f"Full product CI / {leg}", "status": "completed", "conclusion": conclusion,
        "html_url": f"{BASE}/actions/runs/50/job/{job_id}",
        "steps": [{"name": step, "number": 3, "conclusion": conclusion}, *steps], **fields,
    }


class ProductNightlyTests(unittest.TestCase):
    def setUp(self):
        self.current = run(50, status="in_progress", conclusion=None)
        self.history = []
        self.jobs = {(50, 1): [job("linux-x64 (native)", "failure")]}
        self.issues = []
        self.logs = {}
        self.trx = None
        self.comments = []

    def fake_gh(self, repo, path, *args, **kwargs):
        if path.startswith("actions/workflows/42/runs?"):
            return json.dumps({"workflow_runs": self.history})
        if path.startswith("actions/runs/") and "/attempts/" in path:
            parts = path.split("/")
            jobs = self.jobs[(int(parts[2]), int(parts[4]))]
            return json.dumps([{"jobs": jobs}])
        if path.startswith("actions/runs/50/artifacts?"):
            return json.dumps([{"artifacts": [{"id": 13, "expired": False}]}])
        if path == "actions/artifacts/13/zip":
            self.assertTrue(kwargs["binary"])
            return self.trx
        if path == "issues?state=all&labels=scheduled-failure&per_page=100":
            return json.dumps([self.issues])
        if path == "issues/12/comments?per_page=100":
            return json.dumps([self.comments])
        if path.startswith("actions/jobs/") and path.endswith("/logs"):
            return self.logs.get(int(path.split("/")[2]), "")
        self.fail(f"Unexpected API call: {path}")

    def plan(self, ref=MAIN):
        with patch("report_scheduled_failure.gh", side_effect=self.fake_gh):
            return nightly_plan("example/galaxy", self.current, ref)[1]

    def open_issue(self, state="open", flaky=False):
        path, payload = self.plan()[0]
        self.assertEqual("issues", path)
        self.issues = [{"number": 12, "state": state, "body": payload["body"], "user": BOT,
                        "labels": [{"name": "flaky"}] if flaky else []}]
        return payload

    def move(self, number, jobs, attempt=1):
        self.current = run(number, attempt, status="in_progress", conclusion=None)
        self.jobs[(number, attempt)] = jobs

    def test_p0_and_last_green_of_the_same_leg_not_the_most_recent_run(self):
        self.history = [run(49), run(48, conclusion="failure"), run(47)]
        self.jobs[(49, 1)] = [job("win-x64 (native)", "success"), job("linux-x64 (native)", "skipped")]
        self.jobs[(48, 1)] = [job("linux-x64 (native)", "success", job_id=481)]
        _, payload = self.plan()[0]
        self.assertEqual(["scheduled-failure", "bug", "P0"], payload["labels"])
        self.assertIn(f"First bad SHA: `{run(50)['head_sha']}`", payload["body"])
        self.assertIn(f"{BASE}/compare/{run(48)['head_sha']}...{run(50)['head_sha']}", payload["body"])
        self.assertIn("/job/481", payload["body"])
        self.assertIn("/job/1#step:3:1", payload["body"])

    def test_dedupes_a_test_across_steps_and_attempts_and_reopens(self):
        self.logs = {1: "2026-12-23T06:35:12Z   Failed Galaxy.Tests.Case [120 ms]"}
        first = self.open_issue(state="closed")["body"]
        self.move(51, [job("linux-x64 (native)", "failure", step="Renamed")], attempt=2)
        [(reopen, state), (path, comment)] = self.plan()
        self.assertEqual("issues/12/comments", path)
        self.assertIn("Still failing at", comment["body"])
        self.assertIn("/runs/51/attempts/2", comment["body"])
        self.assertEqual(("issues/12", {"state": "open"}), (reopen, state))
        self.assertEqual(first, self.issues[0]["body"])
        self.comments.append({**comment, "user": BOT})
        self.assertEqual([], self.plan())
        self.jobs[(51, 2)] = [job("win-x64 (native)", "failure")]
        self.assertEqual("issues", self.plan()[0][0])

    def test_step_fallback_dedupes_changed_errors_and_ignores_aggregates(self):
        self.open_issue()
        self.logs[1] = "##[error]Unrelated wording in the same step"
        self.move(51, [
            job("linux-x64 (native)", "failure"),
            job("gate", "failure", job_id=2),
            job("OS coverage", "failure", job_id=3, step="Download all TRX artifacts"),
        ])
        self.assertEqual(["issues/12/comments"], [path for path, _ in self.plan()])
        self.move(52, [job("linux-x64 (native)", "success"), job("gate", "failure", job_id=2)])
        self.assertEqual("issues", self.plan()[0][0])

    def test_uses_failed_trx_test_definition_over_console_diagnostics(self):
        data = io.BytesIO()
        with zipfile.ZipFile(data, "w") as archive:
            archive.writestr("results.trx", """<TestRun xmlns="urn:trx"><Results>
                <UnitTestResult testId="test-1" testName="Case" outcome="Failed" />
                <UnitTestResult testId="test-2" testName="PassingCase" outcome="Passed" />
                </Results><TestDefinitions><UnitTest id="test-1">
                <TestMethod className="Galaxy.Tests.Suite" name="Case" />
                </UnitTest></TestDefinitions></TestRun>""")
        self.trx = data.getvalue()
        self.logs[1] = "  Failed OtherClass.OtherTest [40 ms]"
        self.jobs[(50, 1)] = [job("linux-x64 (native)", "failure", steps=[{
            "name": "Upload TRX and test hang diagnostics", "status": "completed", "conclusion": "success",
        }])]
        [(_, payload)] = self.plan()
        self.assertIn("Failed test:\n\n    Galaxy.Tests.Suite.Case", payload["body"])

    def test_only_newer_completed_success_of_the_same_leg_closes(self):
        self.open_issue()
        for number, jobs in [
            (50, [job("linux-x64 (native)", "success")]),
            (51, [job("win-x64 (native)", "success")]),
            (52, [job("linux-x64 (native)", "skipped")]),
            (53, [job("linux-x64 (native)", "cancelled")]),
            (54, [job("linux-x64 (native)", "success", status="in_progress")]),
        ]:
            with self.subTest(number=number):
                self.move(number, jobs, attempt=2)
                self.assertEqual([], self.plan())
        self.move(55, [job("linux-x64 (native)", "success"), job("win-x64 (native)", "failure", job_id=2)])
        self.assertEqual(("issues/12", {"state": "closed", "state_reason": "completed"}), self.plan()[-1])

    def test_flaky_needs_two_consecutive_clean_runs_since_latest_failure(self):
        self.open_issue(flaky=True)
        self.move(53, [job("linux-x64 (native)", "success")])
        self.history = [run(52, conclusion="failure"), run(51), run(50)]
        self.jobs[(52, 1)] = [job("win-x64 (native)", "success")]
        self.jobs[(51, 1)] = [job("linux-x64 (native)", "success")]
        self.assertEqual([], self.plan())
        self.jobs[(52, 1)] = [job("linux-x64 (native)", "success")]
        self.assertEqual("closed", self.plan()[-1][1]["state"])
        self.comments = [{"body": "<!-- galaxy-nightly-bad:52:1 -->", "user": BOT}]
        self.assertEqual([], self.plan())

    def test_untrusted_event_cannot_write(self):
        self.assertEqual([], self.plan("refs/heads/feature"))
        self.current["event"] = "pull_request"
        self.assertEqual([], self.plan())
