import io
import json
import subprocess
import unittest
from unittest.mock import patch
import zipfile

from report_scheduled_failure import nightly_plan, publish_write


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


def trx_upload(conclusion):
    return {"name": "Upload TRX and test hang diagnostics", "status": "completed", "conclusion": conclusion}


def artifact_zip(files):
    data = io.BytesIO()
    with zipfile.ZipFile(data, "w") as archive:
        for name, content in files.items():
            archive.writestr(name, content)
    return data.getvalue()


def trx_archive(xml):
    return artifact_zip({"results.trx": xml})


class ProductNightlyTests(unittest.TestCase):
    def test_saved_spike_failure_does_not_hide_linux_failure_on_reporter_retry(self):
        self.jobs[(50, 1)] = [job("linux-x64 (native)", "failure"),
                             job("Spike compile", "failure", job_id=2,
                                 step="Compile spike projects (compile only)")]
        spike = next(payload for _, payload in self.plan() if "Leg: Spike compile" in payload["body"])
        self.issues = [{"number": 12, "state": "open", "body": spike["body"], "user": BOT, "labels": []}]
        self.move(50, [], attempt=2)
        [(path, alert)] = self.plan()
        self.assertEqual("issues", path)
        self.assertIn("Leg: linux-x64", alert["body"])

    def test_moved_compile_reuses_legacy_issue_and_requires_spike_green(self):
        step = "Compile spike projects (compile only)"
        self.jobs[(50, 1)] = [job("linux-x64 (native)", "failure", step=step)]
        self.open_issue()
        linux = job("linux-x64 (native)", "success")
        self.move(51, [linux])
        self.assertEqual([], self.plan())
        self.jobs[(51, 1)].append(job("Spike compile", "failure", job_id=2, step=step))
        self.assertEqual(["issues/12/comments"], [path for path, _ in self.plan()])
        self.jobs[(51, 1)][1] = job("Spike compile", "success", job_id=2, step=step)
        self.assertEqual(("issues/12", {"state": "closed", "state_reason": "completed"}), self.plan()[-1])

    def setUp(self):
        self.current = run(50, status="in_progress", conclusion=None)
        self.history = []
        self.jobs = {(50, 1): [job("linux-x64 (native)", "failure")]}
        self.issues = []
        self.logs = {}
        self.trx = None
        self.comments = []
        self.api_errors = {}

    def fake_gh(self, repo, path, *args, **kwargs):
        if path in self.api_errors:
            raise self.api_errors[path]
        if path.startswith("actions/workflows/42/runs?"):
            return json.dumps({"workflow_runs": self.history})
        if path.startswith("actions/runs/") and "/attempts/" in path:
            parts = path.split("/")
            jobs = self.jobs[(int(parts[2]), int(parts[4]))]
            return json.dumps([{"jobs": jobs}])
        if path.startswith("actions/runs/") and "/artifacts?" in path:
            has_fixture = path.startswith("actions/runs/50/artifacts?name=trx-linux-x64&") and self.trx is not None
            return json.dumps([{"artifacts": [{"id": 13, "expired": False}] if has_fixture else []}])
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
        self.logs[3] = "No artifacts found for workflow run 51."
        self.move(51, [
            job("linux-x64 (native)", "failure", steps=[trx_upload("failure")]),
            job("gate", "failure", job_id=2),
            job("OS coverage", "failure", job_id=3, step="Download all TRX artifacts"),
        ])
        self.assertEqual(["issues/12/comments"], [path for path, _ in self.plan()])
        self.move(52, [job("linux-x64 (native)", "success"), job("gate", "failure", job_id=2)])
        self.assertEqual("issues", self.plan()[0][0])

    def test_uses_failed_trx_test_definition_over_console_diagnostics(self):
        self.trx = trx_archive("""<TestRun xmlns="urn:trx"><Results>
                <UnitTestResult testId="test-1" testName="Case" outcome="Failed" />
                <UnitTestResult testId="test-2" testName="PassingCase" outcome="Passed" />
                </Results><TestDefinitions><UnitTest id="test-1">
                <TestMethod className="Galaxy.Tests.Suite" name="Case" />
                </UnitTest></TestDefinitions></TestRun>""")
        self.logs[1] = "  Failed OtherClass.OtherTest [40 ms]"
        self.jobs[(50, 1)] = [job("linux-x64 (native)", "failure", steps=[trx_upload("success")])]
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

    def test_historical_green_cannot_close_past_a_newer_unreported_red(self):
        self.open_issue()
        nested_rid = "Build and test linux-x64 / linux-x64 (native)"
        self.jobs[(51, 1)] = []
        self.move(51, [job(nested_rid, "success")], attempt=2)
        self.history = [run(52, attempt=2, conclusion="failure"), run(51), run(50)]
        self.jobs[(52, 1)] = [job(nested_rid, "failure")]
        self.jobs[(52, 2)] = []
        self.assertEqual([], self.plan())

        self.issues[0]["labels"] = [{"name": "flaky"}]
        self.move(53, [job(nested_rid, "success")])
        self.assertEqual([], self.plan())
        self.history.insert(0, run(53))
        self.move(54, [job(nested_rid, "success")])
        self.assertEqual(("issues/12", {"state": "closed", "state_reason": "completed"}), self.plan()[-1])

    def test_reporter_only_retry_finishes_close_with_original_clean_marker(self):
        self.open_issue(flaky=True)
        self.history = [run(51)]
        self.jobs[(51, 1)] = [job("linux-x64 (native)", "success")]
        self.move(52, [job("linux-x64 (native)", "success")])
        [(path, clean), close] = self.plan()
        self.assertEqual("issues/12/comments", path)
        self.assertIn("<!-- galaxy-nightly-clean:52:1 -->", clean["body"])
        self.move(52, [], attempt=2)
        self.comments = [{"body": "<!-- galaxy-nightly-clean:52:2 -->", "user": BOT}]
        self.assertEqual([], self.plan())
        self.comments = [{**clean, "user": BOT}]
        self.assertEqual([close], self.plan())
        self.history.insert(0, run(53, conclusion="failure"))
        self.jobs[(53, 1)] = [job("linux-x64 (native)", "failure")]
        self.assertEqual([], self.plan())

    def test_untrusted_event_cannot_write(self):
        self.assertEqual([], self.plan("refs/heads/feature"))
        self.current["event"] = "pull_request"
        self.assertEqual([], self.plan())

    def test_reporter_only_retry_reuses_original_failure_attempt_without_recovery(self):
        self.open_issue()
        matrix = [job("linux-x64 (native)", "success"), job("win-x64 (native)", "failure", job_id=2)]
        self.move(51, matrix)
        original = self.plan()[0]
        self.move(51, [{"name": "Report product nightly", "status": "in_progress", "conclusion": None}], attempt=2)
        self.move(51, [], attempt=3)
        self.assertEqual([original], self.plan())
        self.assertIn("galaxy-nightly-bad:51:1", original[1]["body"])
        self.assertIn("/runs/51/attempts/1", original[1]["body"])
        self.issues = [{"number": 12, "state": "open", "body": original[1]["body"], "user": BOT, "labels": []}]
        self.assertEqual([], self.plan())

    def test_stale_replay_records_the_failure_and_closes_the_created_issue(self):
        self.move(50, [], attempt=2)
        self.jobs[(53, 1)] = [job("linux-x64 (native)", "skipped"), job("win-x64 (native)", "success")]
        self.history = [run(53), run(50)]
        self.assertNotIn("_close_on_create", self.plan()[0][1])
        self.jobs[(52, 1)] = [job("linux-x64 (native)", "skipped")]
        self.jobs[(52, 2)] = [job("linux-x64 (native)", "success", job_id=522)]
        self.history = [run(53), run(52, attempt=2), run(50)]
        [(path, payload)] = self.plan()
        self.assertIn("galaxy-nightly-bad:50:1", payload["body"])
        self.assertIn("Recovered in [run 52]", payload["body"])
        with patch("report_scheduled_failure.gh", side_effect=['{"number": 12}', ""]) as api:
            publish_write("example/galaxy", path, payload)
        create, close = api.call_args_list
        self.assertEqual(("example/galaxy", "issues"), create.args)
        self.assertNotIn("_close_on_create", create.kwargs["payload"])
        body = create.kwargs["payload"]["body"]
        self.assertIn("<!-- galaxy-nightly-clean:52:2 -->", body)
        self.assertEqual(("example/galaxy", "issues/12"), close.args)
        self.assertEqual("PATCH", close.kwargs["method"])
        self.assertEqual("closed", close.kwargs["payload"]["state"])
        self.issues = [{"number": 12, "state": "closed", "body": body, "user": BOT, "labels": []}]
        self.move(51, [job("linux-x64 (native)", "failure")], attempt=3)
        self.assertEqual([], self.plan())

    def test_stale_product_failure_is_recorded_without_leaving_a_p0_open(self):
        self.history = [run(51), run(50)]
        self.jobs[(51, 1)] = [job("linux-x64 (native)", "success", job_id=511)]
        for attempt in (1, 2):
            with self.subTest(product_attempt=attempt):
                self.move(50, [job("linux-x64 (native)", "failure")], attempt=attempt)
                [(path, payload)] = self.plan()
                self.assertEqual("issues", path)
                self.assertTrue(payload["_close_on_create"])
                self.assertIn(f"<!-- galaxy-nightly-bad:50:{attempt} -->", payload["body"])
                self.assertIn("<!-- galaxy-nightly-clean:51:1 -->", payload["body"])
                self.assertIn("Recovered in [run 51]", payload["body"])
        self.issues = [{"number": 12, "state": "open", "body": payload["body"], "user": BOT, "labels": []}]
        self.assertEqual([("issues/12", {"state": "closed", "state_reason": "completed"})], self.plan())

    def test_stale_replay_requires_two_consecutive_greens_to_close_an_existing_flaky_issue(self):
        self.open_issue(flaky=True)
        self.move(50, [], attempt=2)
        self.history = [run(53), run(52), run(51), run(50)]
        self.jobs[(51, 1)] = [job("linux-x64 (native)", "success")]
        self.jobs[(52, 1)] = [job("linux-x64 (native)", "cancelled")]
        self.jobs[(53, 1)] = [job("linux-x64 (native)", "success")]
        self.assertEqual([], self.plan())
        self.jobs[(52, 1)] = [job("linux-x64 (native)", "success")]
        [(path, clean), close] = self.plan()
        self.assertEqual("issues/12/comments", path)
        self.assertIn("<!-- galaxy-nightly-clean:53:1 -->", clean["body"])
        self.assertEqual(("issues/12", {"state": "closed", "state_reason": "completed"}), close)
        self.comments = [{"body": "<!-- galaxy-nightly-bad:53:1 -->", "user": BOT}]
        self.assertEqual([], self.plan())
        self.comments = [{**clean, "user": BOT}]
        self.issues[0]["state"] = "closed"
        self.move(51, [job("linux-x64 (native)", "failure")], attempt=3)
        self.assertEqual([], self.plan())

    def test_replay_does_not_close_on_greens_before_an_unreported_red(self):
        self.open_issue(flaky=True)
        self.move(50, [], attempt=2)
        self.jobs[(51, 1)] = [job("linux-x64 (native)", "success")]
        self.jobs[(52, 1)] = [job("linux-x64 (native)", "success")]
        self.jobs[(53, 1)] = [job("linux-x64 (native)", "failure")]
        self.jobs[(53, 2)] = []
        self.jobs[(53, 3)] = [job("linux-x64 (native)", "success")]
        for attempt in (1, 2, 3):
            with self.subTest(red_run_latest_attempt=attempt):
                self.history = [run(53, attempt, conclusion="failure"), run(52), run(51), run(50)]
                self.assertEqual([], self.plan())
        self.jobs[(54, 1)] = [job("linux-x64 (native)", "success")]
        self.jobs[(55, 1)] = [job("linux-x64 (native)", "success")]
        self.history[:0] = [run(55), run(54)]
        [(_, clean), close] = self.plan()
        self.assertIn("<!-- galaxy-nightly-clean:55:1 -->", clean["body"])
        self.assertEqual("closed", close[1]["state"])

    def test_history_outage_still_files_p0_but_defers_flaky_closure(self):
        self.open_issue(flaky=True)
        self.move(53, [job("linux-x64 (native)", "success"), job("win-x64 (native)", "failure", job_id=2)])
        self.history = [run(52)]
        for path in ["actions/workflows/42/runs?branch=main&per_page=50&page=1",
                     "actions/runs/52/attempts/1/jobs?per_page=100"]:
            with self.subTest(path=path):
                self.api_errors = {path: subprocess.CalledProcessError(1, ["gh", "api"])}
                with patch("sys.stderr", new_callable=io.StringIO) as stderr:
                    [(endpoint, payload)] = self.plan()
                    self.assertIn("Could not read product nightly history", stderr.getvalue())
                self.assertEqual("issues", endpoint)
                self.assertIn("P0", payload["labels"])
                self.assertIn("Last green SHA: Unavailable", payload["body"])

    def test_last_green_uses_latest_execution_of_the_leg_in_a_partial_rerun(self):
        self.history = [run(49, attempt=2), run(48)]
        self.jobs[(49, 2)] = [job("win-x64 (native)", "success")]
        self.jobs[(49, 1)] = [job("linux-x64 (native)", "success", job_id=491)]
        self.jobs[(48, 1)] = [job("linux-x64 (native)", "success", job_id=481)]
        self.assertIn("/job/491", self.plan()[0][1]["body"])
        self.jobs[(49, 2)].append(job("linux-x64 (native)", "failure", job_id=492))
        self.assertIn("/job/481", self.plan()[0][1]["body"])

    def test_flaky_recovery_does_not_use_earlier_attempt_of_partial_rerun(self):
        self.open_issue(flaky=True)
        self.move(53, [job("linux-x64 (native)", "success"), job("win-x64 (native)", "failure", job_id=2)])
        self.history = [run(52, attempt=2)]
        self.jobs[(52, 2)] = [job("osx-arm64 (native)", "success")]
        self.jobs[(52, 1)] = [job("linux-x64 (native)", "success"), job("win-x64 (native)", "success", job_id=521)]
        [(path, payload)] = self.plan()
        self.assertEqual("issues", path)
        self.assertIn("/job/521", payload["body"])

    def test_retired_rid_does_not_open_a_nightly_issue(self):
        self.move(53, [job("osx-x64 (native)", "failure"), job("osx-arm64 (native)", "success", job_id=2)])
        self.assertEqual([], self.plan())

    def test_theory_rows_remain_distinct_and_match_console_fallback(self):
        self.trx = trx_archive("""<TestRun xmlns="urn:trx"><Results>
            <UnitTestResult testId="test-1" testName="Case(row: &quot;a b&quot;)" outcome="Failed" />
            <UnitTestResult testId="test-2" testName="Case(row: &quot;a  b&quot;)" outcome="Failed" />
            <UnitTestResult testId="test-3" outcome="Failed" />
            <UnitTestResult testId="test-4" testName="SameDisplay" outcome="Failed" />
            <UnitTestResult testId="test-5" testName="SameDisplay" outcome="Failed" />
            </Results><TestDefinitions>
            <UnitTest id="test-1"><TestMethod className="Galaxy.Tests.Suite" name="Case" /></UnitTest>
            <UnitTest id="test-2"><TestMethod className="Galaxy.Tests.Suite" name="Case" /></UnitTest>
            </TestDefinitions></TestRun>""")
        self.jobs[(50, 1)] = [job("linux-x64 (native)", "failure", steps=[trx_upload("success")])]
        bodies = [payload["body"] for _, payload in self.plan()]
        self.assertEqual(5, len({body.partition("\n")[0] for body in bodies}))
        self.assertTrue(any("testId: test-3" in body for body in bodies))
        first = next(body for body in bodies if 'Case(row: "a b")' in body)
        self.issues = [{"number": 12, "state": "open", "body": first, "user": BOT, "labels": []}]
        self.move(51, [job("linux-x64 (native)", "failure")])
        self.logs[1] = '2026-12-23T06:35:12Z   Failed Galaxy.Tests.Suite.Case(row: "a b") [120 ms]'
        self.assertEqual(["issues/12/comments"], [path for path, _ in self.plan()])

    def test_custom_display_collisions_across_trx_files_do_not_merge_methods(self):
        def artifact(display):
            return artifact_zip({f"{suite}.trx": f"""<TestRun><Results>
                <UnitTestResult testId="case-1" testName="{display}" outcome="Failed" />
                </Results><TestDefinitions><UnitTest id="case-1">
                <TestMethod className="Galaxy.Tests.{suite}" name="Case" />
                </UnitTest></TestDefinitions></TestRun>""" for suite in ("First", "Second")})

        self.trx = artifact("Shared display")
        original = [payload["body"] for _, payload in self.plan()]
        self.assertEqual(2, len({body.partition("\n")[0] for body in original}))
        self.assertTrue(any("Galaxy.Tests.First.Case" in body for body in original))
        self.assertTrue(any("Galaxy.Tests.Second.Case" in body for body in original))
        self.trx = artifact("Renamed display")
        self.assertEqual({body.partition("\n")[0] for body in original},
                         {payload["body"].partition("\n")[0] for _, payload in self.plan()})

    def test_coverage_requires_missing_trx_and_a_missing_input_failure(self):
        self.jobs[(50, 1)] = [
            job("linux-x64 (native)", "failure", steps=[trx_upload("success")]),
            job("OS coverage", "failure", job_id=2, step="Verify OS-gated tests for the selected families"),
        ]
        self.trx = artifact_zip({"Galaxy.Tests-Sequence_abcd.xml": "<TestSequence />"})
        self.logs[2] = "2026-12-23T06:35:12Z   [ERROR] No .trx files were found."
        self.assertEqual(["Product CI nightly: linux-x64 failed"], [payload["title"] for _, payload in self.plan()])

        self.logs[2] += "\n[ERROR] Failed to parse TRX file 'other.trx': malformed content"
        self.assertIn("OS coverage failed", self.plan()[-1][1]["title"])

        self.trx = trx_archive("<TestRun />")
        self.logs[2] = "[ERROR] No .trx files were found."
        self.assertIn("OS coverage failed", self.plan()[-1][1]["title"])
