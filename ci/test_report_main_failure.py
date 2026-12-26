import json
import subprocess
import unittest
from unittest.mock import patch

import report_main_failure as report
import report_scheduled_failure as shared


REPO = "example/galaxy"
MAIN = "refs/heads/main"
BOT = {"id": 5, "login": "github-actions[bot]"}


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

    def api(self, repo, path, *args):
        self.assertEqual(REPO, repo)
        self.calls.append(path)
        if path in self.unavailable:
            raise subprocess.TimeoutExpired("gh", 60)
        if path == "actions/runs/42":
            return json.dumps(self.latest)
        if path == "actions/runs/42/attempts/1":
            return json.dumps(self.run)
        if path.startswith("actions/workflows/18/runs?"):
            return json.dumps({"workflow_runs": self.history})
        if path == "actions/jobs/18/logs":
            return '  Failed Galaxy.Wire.Tests.Trace(case: "secret") [1 ms]'
        raise AssertionError(path)

    def api_pages(self, repo, path, key=None):
        self.assertEqual(REPO, repo)
        self.calls.append(path)
        if path.startswith("issues?"):
            return iter(self.issues)
        if path.startswith("issues/9/comments?"):
            return iter(self.comments)
        if path.startswith("commits/"):
            return iter(self.prs)
        if path == f"actions/runs/42/attempts/{self.run['run_attempt']}/jobs?per_page=100":
            return iter(self.jobs)
        raise AssertionError(path)

    def writes(self, ref=MAIN):
        return report.plan(REPO, self.run["id"], self.run["run_attempt"], ref)[1]

    def incident(self, initial_run):
        self.issues = [{"number": 9, "user": BOT, "body": report.ISSUE + "\n" + report.event("bad", initial_run)}]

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
                                 "actions/workflows/18/runs?branch=main&event=push&status=success&per_page=20"})
        [(_, payload)] = self.writes()
        self.assertIn("<code>gate</code>", payload["body"])
        self.assertIn("No unique merged PR found.", payload["body"])

    def test_untrusted_and_cancelled_sources_do_not_query_or_write_issues(self):
        for update in (
            {"event": "pull_request"}, {"event": "merge_group"}, {"event": "workflow_dispatch"},
            {"head_branch": "other"}, {"path": ".github/workflows/nightly-ci.yml"},
            {"head_repository": {"full_name": "fork/galaxy"}}, {"conclusion": "cancelled"},
        ):
            with self.subTest(update=update), patch.dict(self.run, update):
                self.calls.clear()
                self.assertEqual([], self.writes())
                self.assertEqual(["actions/runs/42"], self.calls)
        self.calls.clear()
        self.assertEqual([], self.writes(ref="refs/heads/other"))
        self.assertEqual([], self.calls)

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
        self.history.append(green)
        self.assertEqual([], self.writes())

    def test_newer_retry_does_not_hide_failure_unless_it_succeeded(self):
        self.latest = {**self.run, "run_attempt": 2, "conclusion": "cancelled"}
        [(_, payload)] = self.writes()
        self.assertIn("/runs/42/attempts/1", payload["body"])
        self.latest["conclusion"] = "success"
        self.assertEqual([], self.writes())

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
