import json
import subprocess
import unittest
from unittest.mock import patch

import report_main_failure as report
import report_scheduled_failure as shared


REPO = "example/galaxy"
MAIN = "refs/heads/main"
BOT = {"id": 5, "login": "github-actions[bot]"}
HISTORY = "actions/workflows/18/runs?branch=main&event=push"


class MainFailureTests(unittest.TestCase):
    def setUp(self):
        self.run = {
            "id": 42, "workflow_id": 18, "path": report.CI_PATH, "status": "completed",
            "head_branch": "main", "event": "push", "conclusion": "failure",
            "head_sha": "a" * 40, "run_number": 80, "run_attempt": 1,
            "repository": {"full_name": REPO}, "head_repository": {"full_name": REPO},
        }
        self.latest = self.run
        self.history = []
        self.attempts = {}
        self.jobs_by_attempt = {}
        self.annotations = []
        self.unavailable = set()
        self.prs = [{"number": 27, "merged_at": "2026-12-26T00:00:00Z",
                     "merge_commit_sha": self.run["head_sha"], "base": {"ref": "main", "repo": {"full_name": REPO}}}]
        self.issues = []
        self.comments = []
        self.calls = []
        self.jobs = [
            {"id": 17, "name": "Build and test linux-x64 / linux-x64 (native)", "conclusion": "failure",
             "steps": [{"name": "Build and test", "conclusion": "failure"}]},
            {"id": 18, "name": "Wire conformance", "conclusion": "timed_out",
             "steps": [{"name": "<@team>", "conclusion": "timed_out"}]},
            {"id": 19, "name": "gate", "conclusion": "failure", "steps": []},
        ]
        patches = (
            patch.object(report, "gh", side_effect=self.api),
            patch.object(report, "pages", side_effect=self.api_pages),
            patch.object(shared, "pages", side_effect=self.api_pages),
            patch.object(report, "product_trx_evidence",
                         return_value=(True, {(json.dumps(["Galaxy.Tests.Fails", "123"]), "Fails(secret)", "")})),
        )
        for mock in patches:
            mock.start()
            self.addCleanup(mock.stop)

    def api(self, repo, path, *args, deadline=None):
        self.assertEqual(REPO, repo)
        self.calls.append(path)
        if path in self.unavailable:
            raise subprocess.TimeoutExpired("gh", 60)
        if path == "actions/runs/42":
            return json.dumps(self.latest)
        if path == "actions/runs/42/attempts/1":
            return json.dumps(self.run)
        if path in self.attempts:
            return json.dumps(self.attempts[path])
        if path.startswith(HISTORY):
            status = path.split("&status=", 1)[1].split("&", 1)[0] if "&status=" in path else None
            return json.dumps({"workflow_runs": [run for run in self.history if not status
                                                 or run["conclusion"] == status]})
        if path == "actions/jobs/18/logs":
            return '  Failed Galaxy.Wire.Tests.Trace(case: "secret") [1 ms]'
        raise AssertionError(path)

    def api_pages(self, repo, path, key=None, *, deadline=None):
        self.assertEqual(REPO, repo)
        self.calls.append(path)
        if path.startswith("issues?"):
            return iter(issue for issue in self.issues if "state=all" in path or issue["state"] == "open")
        if path.startswith("issues/9/comments?"):
            return iter(self.comments)
        if path.startswith("commits/"):
            return iter(self.prs)
        if path in self.jobs_by_attempt:
            return iter(self.jobs_by_attempt[path])
        if path == f"actions/runs/42/attempts/{self.run['run_attempt']}/jobs?per_page=100":
            return iter(self.jobs)
        if path == "check-runs/18/annotations?per_page=100":
            return iter(self.annotations)
        raise AssertionError(path)

    def writes(self, ref=MAIN):
        return report.plan(REPO, self.run["id"], self.run["run_attempt"], ref)[1]

    def incident(self, initial_run, state="open"):
        self.issues = [{"number": 9, "user": BOT, "state": state,
                        "body": report.ISSUE + "\n" + report.event("bad", initial_run)}]

    def test_failure_includes_evidence_and_falls_back_to_log_names(self):
        [(target, payload)] = self.writes()
        self.assertEqual("issues", target)
        self.assertEqual(["bug", "P0"], payload["labels"])
        for text in ("linux-x64", "Wire conformance", "Galaxy.Tests.Fails", "Galaxy.Wire.Tests.Trace",
                     self.run["head_sha"], "/pull/27", "/runs/42/attempts/1"):
            self.assertIn(text, payload["body"])
        self.assertNotIn("secret", payload["body"])
        self.assertNotIn("<code>gate</code>", payload["body"])
        self.assertIn("&lt;&#64;team&gt;", payload["body"])

    def test_gate_only_and_missing_evidence_still_report(self):
        self.jobs = self.jobs[-1:]
        self.prs = []
        self.unavailable.update({"actions/jobs/19/logs",
                                 f"{HISTORY}&status=success&per_page=1"})
        [(_, payload)] = self.writes()
        self.assertIn("<code>gate</code>", payload["body"])
        self.assertIn("No unique merged PR found.", payload["body"])

    def test_untrusted_sources_do_not_query_or_write_issues(self):
        for update in (
            {"event": "pull_request"}, {"event": "merge_group"}, {"event": "workflow_dispatch"},
            {"head_branch": "other"}, {"path": ".github/workflows/nightly-ci.yml"},
            {"head_repository": {"full_name": "fork/galaxy"}},
        ):
            with self.subTest(update=update), patch.dict(self.run, update):
                self.calls.clear()
                self.assertEqual([], self.writes())
                self.assertEqual(["actions/runs/42"], self.calls)
        self.calls.clear()
        self.assertEqual([], self.writes(ref="refs/heads/other"))
        self.assertEqual([], self.calls)

    def test_cancelled_attempt_needs_a_verified_timeout_to_report(self):
        self.incident({**self.run, "run_number": 79})
        self.run["conclusion"] = "cancelled"
        self.jobs[1].update(conclusion="cancelled", check_run_url=f"https://api.github.com/repos/{REPO}/check-runs/18")
        timeout = {"annotation_level": "failure", "path": ".github", "start_line": 1, "title": None,
                   "message": "The job has exceeded the maximum execution time of 30m0s"}
        self.annotations = [{**timeout, "path": "test/SomeTest.gs"}]
        self.assertEqual([], self.writes())
        self.assertFalse(any(path.startswith("issues?") for path in self.calls))
        self.annotations = [timeout]
        [(target, payload)] = self.writes()
        self.assertEqual("issues/9/comments", target)
        self.assertIn("maximum execution time", payload["body"])
        self.assertIn("timed_out", payload["body"])
        self.assertNotIn("Main is green", payload["body"])
        self.assertNotIn("linux-x64", payload["body"])

    def test_workflow_timeout_without_attributed_job_still_reports(self):
        self.run["conclusion"] = "timed_out"
        self.jobs = []
        [(target, payload)] = self.writes()
        self.assertEqual("issues", target)
        self.assertIn("No failing job was attributed", payload["body"])

    def test_dedup_uses_only_reporter_receipts(self):
        self.incident({**self.run, "run_number": 79})
        self.comments = [{"user": {"id": 101}, "body": report.event("bad", self.run)}]
        [(target, payload)] = self.writes()
        self.assertEqual("issues/9/comments", target)
        self.assertEqual({"body"}, payload.keys())
        self.comments.append({"user": BOT, "body": payload["body"]})
        self.assertEqual([], self.writes())

    def test_only_a_newer_green_main_push_supersedes_a_failure(self):
        green = {**self.run, "run_number": 81, "head_sha": "b" * 40, "conclusion": "success"}
        self.history = [{**green, "event": "pull_request"}, {**green, "run_number": 79}]
        self.assertEqual(1, len(self.writes()))
        self.history.insert(0, green)
        self.assertEqual([], self.writes())

    def test_newer_retry_does_not_hide_failure_unless_it_succeeded(self):
        self.latest = {**self.run, "run_attempt": 2, "conclusion": "cancelled"}
        [(_, payload)] = self.writes()
        self.assertIn("/runs/42/attempts/1", payload["body"])
        self.latest["conclusion"] = "success"
        self.assertEqual([], self.writes())

    def test_intervening_green_supersedes_a_red_followed_by_cancellation(self):
        self.latest = {**self.run, "run_attempt": 3, "conclusion": "cancelled"}
        self.attempts["actions/runs/42/attempts/2"] = {**self.run, "run_attempt": 2, "conclusion": "success"}
        self.assertEqual([], self.writes())

    def test_newer_push_can_have_a_green_attempt_before_cancellation(self):
        green = {**self.run, "id": 43, "run_number": 81, "head_sha": "b" * 40, "conclusion": "success"}
        self.history = [{**green, "run_attempt": 2, "conclusion": "cancelled"}, self.run]
        self.attempts["actions/runs/43/attempts/1"] = {**green, "head_branch": "other"}
        self.assertEqual(1, len(self.writes()))
        self.attempts["actions/runs/43/attempts/1"] = green
        self.assertEqual([], self.writes())

    def test_closed_incident_receipts_dedup_without_reopening(self):
        self.incident({**self.run, "run_number": 79}, state="closed")
        self.comments = [{"user": BOT, "body": report.event("bad", self.run)}]
        self.assertEqual([], self.writes())
        self.run["run_attempt"] += 1
        [(target, _)] = self.writes()
        self.assertEqual("issues", target)

    def test_shared_evidence_deadline_keeps_all_failed_legs(self):
        self.jobs = self.jobs[:2]
        with patch.object(report.time, "monotonic", return_value=0) as clock:
            def slow_artifact(*args, deadline):
                self.assertEqual(report.EVIDENCE_SECONDS, deadline)
                clock.return_value = deadline
                return None, set()

            with patch.object(report, "product_trx_evidence", side_effect=slow_artifact):
                [(target, payload)] = self.writes()
        self.assertEqual("issues", target)
        self.assertIn("linux-x64", payload["body"])
        self.assertIn("Wire conformance", payload["body"])
        self.assertIn("reporter deadline", payload["body"])
        self.assertFalse(any(path.endswith("/logs") for path in self.calls))

    def test_success_records_recovery_once_and_never_closes(self):
        self.incident(self.run)
        self.run["conclusion"] = "success"
        self.assertEqual([], self.writes())
        self.run["run_attempt"] = 2
        [(target, payload)] = self.writes()
        self.assertEqual("issues/9/comments", target)
        self.assertEqual({"body"}, payload.keys())
        self.assertIn("Main is green", payload["body"])
        self.comments = [{"user": BOT, "body": payload["body"]}]
        self.run["run_number"] += 1
        self.assertEqual([], self.writes())
        self.run["conclusion"] = "failure"
        self.assertEqual("issues/9/comments", self.writes()[0][0])

    def test_delayed_green_cannot_recover_a_newer_failure(self):
        self.incident(self.run)
        self.run.update(conclusion="success", run_number=81)
        self.history = [{**self.run, "run_number": 82, "conclusion": "failure"}]
        self.assertEqual([], self.writes())
        self.run["run_number"] = 83
        self.assertIn("Main is green", self.writes()[0][1]["body"])

    def test_delayed_green_cannot_recover_a_newer_timeout(self):
        self.incident(self.run)
        self.run.update(conclusion="success", run_number=81)
        newer = {**self.run, "id": 43, "run_number": 82, "conclusion": "timed_out"}
        self.history = [newer]
        self.assertEqual([], self.writes())

        newer["conclusion"] = "cancelled"
        self.jobs_by_attempt["actions/runs/43/attempts/1/jobs?per_page=100"] = [
            {**self.jobs[1], "conclusion": "cancelled",
             "check_run_url": f"https://api.github.com/repos/{REPO}/check-runs/18"}
        ]
        self.annotations = [{"annotation_level": "failure", "path": ".github", "start_line": 1, "title": None,
                             "message": "The job has exceeded the maximum execution time of 30m0s"}]
        self.assertEqual([], self.writes())
        self.annotations.clear()
        self.assertIn("Main is green", self.writes()[0][1]["body"])

    def test_cancelled_retry_does_not_erase_a_newer_failure(self):
        self.incident(self.run)
        self.run.update(conclusion="success", run_number=81)
        for run_id, run_number, cancelled_attempt in ((43, 82, 2), (42, 81, 3)):
            with self.subTest(same_push=run_id == self.run["id"]):
                self.latest = self.run
                self.history = []
                cancelled = {**self.run, "id": run_id, "run_number": run_number,
                             "run_attempt": cancelled_attempt, "conclusion": "cancelled"}
                if run_id == self.run["id"]:
                    self.latest = cancelled
                else:
                    self.history = [cancelled]
                self.jobs_by_attempt[f"actions/runs/{run_id}/attempts/{cancelled_attempt}/jobs?per_page=100"] = []
                earlier = cancelled_attempt - 1
                self.attempts[f"actions/runs/{run_id}/attempts/{earlier}"] = {
                    **cancelled, "run_attempt": earlier, "conclusion": "failure",
                }
                self.assertEqual([], self.writes())
