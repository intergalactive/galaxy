import io
import json
import subprocess
import unittest
from unittest.mock import patch
import zipfile

from report_scheduled_failure import main, nightly_plan, publish_write, publish_writes, reconcile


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
        self.annotations = {}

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
        if path in {"issues/12/comments?per_page=100", "issues/13/comments?per_page=100"}:
            return json.dumps([self.comments if path.startswith("issues/12/") else []])
        if path.startswith("actions/jobs/") and path.endswith("/logs"):
            return self.logs.get(int(path.split("/")[2]), "")
        if path.startswith("check-runs/") and "/annotations?" in path:
            return json.dumps([self.annotations[int(path.split("/")[1])]])
        self.fail(f"Unexpected API call: {path}")

    def plan(self, ref=MAIN, product_result=None):
        return self.plan_result(ref, product_result)[1]

    def plan_result(self, ref=MAIN, product_result=None):
        with patch("report_scheduled_failure.gh", side_effect=self.fake_gh):
            return nightly_plan("example/galaxy", self.current, ref, product_result)

    def open_issue(self, state="open", flaky=False):
        path, payload = self.plan()[0]
        self.assertEqual("issues", path)
        self.issues = [{"number": 12, "state": state, "body": payload["body"], "user": BOT,
                        "labels": [{"name": "flaky"}] if flaky else []}]
        return payload

    def assert_recorded_without_reopening(self, attempt):
        [(path, comment)] = self.plan()
        self.assertEqual("issues/12/comments", path)
        self.assertIn(f"<!-- galaxy-nightly-bad:{attempt} -->", comment["body"])
        self.assertIn("Recorded historical failure at", comment["body"])
        self.comments.append({**comment, "user": BOT})
        self.assertEqual([], self.plan())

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

    def test_cancelled_nightly_timeout_is_p0_and_dedupes_without_trx(self):
        leg = job("linux-x64 (native)", "cancelled",
                  check_run_url="https://api.github.com/repos/example/galaxy/check-runs/1")
        leg["steps"][0]["started_at"] = "2026-12-24T05:10:00Z"
        self.current.update(status="completed", conclusion="cancelled")
        self.jobs[(50, 1)] = [leg, job("gate", "cancelled", job_id=2)]
        self.annotations[1] = [{"message": "The operation was canceled.", "path": ".github",
                                "start_line": 1, "annotation_level": "failure"}]
        self.assertEqual([], self.plan())
        self.api_errors["actions/runs/50/artifacts?name=trx-linux-x64&per_page=100"] = AssertionError(
            "timeout attribution should not query TRX")
        self.annotations[1][0]["message"] = "The job has exceeded the maximum execution time of 30m0s"
        payload = self.open_issue()
        self.assertEqual(["scheduled-failure", "bug", "P0"], payload["labels"])
        self.assertIn("Failed timeout:", payload["body"])
        self.assertIn("maximum execution time", payload["body"])
        self.assertEqual([], self.plan())

    def test_red_gate_is_reported_when_upstream_has_no_attributable_failure(self):
        self.move(51, [job("linux-x64 (native)", "cancelled"), job("OS coverage", "skipped", job_id=2),
                       job("gate", "failure", job_id=3, step="Verify product checks")])
        [(_, payload)] = self.plan()
        self.assertIn("Leg: gate", payload["body"])
        self.assertIn("P0", payload["labels"])

    def test_unattributed_red_nightly_is_reported_but_green_product_is_not(self):
        self.current.update(status="completed", conclusion="failure")
        self.jobs[(50, 1)] = [{"name": "Report product nightly", "conclusion": "failure"}]
        [(_, payload)] = self.plan()
        self.assertIn("Unattributed product failure", payload["body"])
        self.assertEqual("P0", payload["labels"][-1])
        self.jobs[(50, 1)].append(job("gate", "success"))
        self.assertEqual([], self.plan())

    def test_watchdog_labels_a_reporter_only_failure_as_p1_not_product_p0(self):
        repository = {"full_name": "example/galaxy"}
        self.current.update(status="completed", conclusion="failure", repository=repository,
                            head_repository=repository, path=".github/workflows/nightly-ci.yml")
        self.jobs[(50, 1)] = [job("gate", "success"), {"name": "Report product nightly", "conclusion": "failure"}]

        def fake(repo, path, *args):
            if path == "actions/runs/50":
                return json.dumps(self.current)
            if path.startswith("actions/workflows/42/runs?"):
                return json.dumps([{"workflow_runs": []}] if "--slurp" in args else {"workflow_runs": []})
            return self.fake_gh(repo, path, *args)

        with patch("report_scheduled_failure.gh", side_effect=fake):
            _, [(path, payload)], failed = reconcile("example/galaxy", 50, 1, MAIN)
            self.assertFalse(failed)
        self.assertEqual("issues", path)
        self.assertIn("Scheduled failure reporter", payload["title"])
        self.assertEqual(["scheduled-failure", "bug", "P1"], payload["labels"])

    def test_watchdog_reports_reporter_timeout_even_when_recovery_also_writes(self):
        self.open_issue()
        self.move(51, [job("linux-x64 (native)", "success"), job("gate", "success", job_id=4),
                       {"id": 5, "name": "Report product nightly", "conclusion": "cancelled",
                        "check_run_url": "https://api.github.com/repos/example/galaxy/check-runs/5"}])
        repository = {"full_name": "example/galaxy"}
        self.current.update(status="completed", conclusion="failure", repository=repository,
                            head_repository=repository, path=".github/workflows/nightly-ci.yml")
        self.annotations[5] = [{"message": "The job has exceeded the maximum execution time of 5m0s",
                                "path": ".github", "start_line": 1, "annotation_level": "failure"}]

        def fake(repo, path, *args):
            if path == "actions/runs/51":
                return json.dumps(self.current)
            if path.startswith("actions/workflows/42/runs?") and "--slurp" in args:
                return json.dumps([{"workflow_runs": []}])
            return self.fake_gh(repo, path, *args)

        with patch("report_scheduled_failure.gh", side_effect=fake):
            _, writes, failed = reconcile("example/galaxy", 51, 1, MAIN)
            self.assertFalse(failed)
            self.assertEqual(["issues", "issues/12/comments", "issues/12"], [path for path, _ in writes])
            self.assertIn("<!-- galaxy-sched-attempt:51:1:5 -->", writes[0][1]["body"])
            self.assertIn("execution time of 5m0s", writes[0][1]["body"])
            self.assertEqual(["scheduled-failure", "bug", "P1"], writes[0][1]["labels"])
            self.current["conclusion"] = "cancelled"
            self.assertEqual(["issues"], [path for path, _ in reconcile("example/galaxy", 51, 1, MAIN)[1]])

    def test_watchdog_publishes_p1_even_when_recovery_write_fails_and_dedupes_retry(self):
        self.open_issue()
        self.move(51, [job("linux-x64 (native)", "success"), job("gate", "success", job_id=4),
                       {"id": 5, "name": "Report product nightly", "conclusion": "failure"}])
        repository = {"full_name": "example/galaxy"}
        self.current.update(status="completed", conclusion="failure", repository=repository,
                            head_repository=repository, path=".github/workflows/nightly-ci.yml")
        attempted = []

        def fake(repo, path, *args, **kwargs):
            if path == "actions/runs/51":
                return json.dumps(self.current)
            if path.startswith("actions/workflows/42/runs?") and "--slurp" in args:
                return json.dumps([{"workflow_runs": []}])
            if "payload" in kwargs:
                attempted.append(path)
                if path == "issues":
                    payload = kwargs["payload"]
                    self.assertIn("P1", payload["labels"])
                    self.issues.append({"number": 13, "state": "open", "body": payload["body"], "user": BOT})
                    return '{"number": 13}'
                raise subprocess.CalledProcessError(1, ["gh", "api"], stderr="recovery write failed")
            return self.fake_gh(repo, path, *args, **kwargs)

        with (patch("report_scheduled_failure.gh", side_effect=fake),
              patch("sys.argv", ["reporter", "--reconcile", "51", "--source-attempt", "1", "--ref", MAIN]),
              patch.dict("os.environ", {"GITHUB_REPOSITORY": "example/galaxy"}),
              patch("sys.stdout", new_callable=io.StringIO), patch("sys.stderr", new_callable=io.StringIO)):
            self.assertEqual(1, main())
            self.assertEqual(1, main())
        self.assertEqual(["issues", "issues/12/comments", "issues/12/comments"], attempted)

    def test_cancelled_nightly_reports_runner_queue_timeout_without_closing_sibling_issue(self):
        self.open_issue()
        self.move(51, [job("linux-x64 (native)", "success"), job("win-x64 (native)", "cancelled", job_id=6,
                           check_run_url="https://api.github.com/repos/example/galaxy/check-runs/6")])
        self.current.update(status="completed", conclusion="cancelled")
        self.annotations[6] = [{"message": "The job has exceeded the maximum execution time while awaiting a runner "
                                            "for 24h0m0s",
                                "path": ".github", "start_line": 1, "annotation_level": "failure"}]
        [(path, payload)] = self.plan()
        self.assertEqual("issues", path)
        self.assertIn("Failed runner-queue-timeout:", payload["body"])
        self.assertIn("awaiting a runner for 24h0m0s", payload["body"])
        self.assertEqual("P0", payload["labels"][-1])

    def test_in_progress_cancelled_product_ignores_sibling_failure_and_recovery(self):
        self.open_issue()
        self.move(51, [job("linux-x64 (native)", "success"),
                       job("win-x64 (native)", "failure", job_id=2)])
        self.assertIsNone(self.current["conclusion"])
        self.assertEqual([], self.plan(product_result="cancelled"))
        self.jobs[(51, 1)].append(job("osx-arm64 (native)", "cancelled", job_id=3,
                                      check_run_url="https://api.github.com/repos/example/galaxy/check-runs/3"))
        self.annotations[3] = [{"message": "The job has exceeded the maximum execution time of 45m0s",
                                "path": ".github", "start_line": 1, "annotation_level": "failure"}]
        [(path, alert)] = self.plan(product_result="cancelled")
        self.assertEqual("issues", path)
        self.assertIn("Leg: osx-arm64", alert["body"])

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

    def test_newer_timeout_in_an_earlier_attempt_blocks_historical_recovery(self):
        self.open_issue()
        self.move(51, [job("linux-x64 (native)", "success")])
        self.history = [run(52, attempt=2, conclusion="cancelled"), run(51), run(50)]
        self.jobs[(52, 2)] = []
        self.jobs[(52, 1)] = [job("linux-x64 (native)", "cancelled", job_id=6,
                                check_run_url="https://api.github.com/repos/example/galaxy/check-runs/6")]
        self.annotations[6] = [{"message": "The operation was canceled.", "path": ".github",
                                "start_line": 1, "annotation_level": "failure"}]
        self.assertEqual("closed", self.plan()[-1][1]["state"])
        self.annotations[6][0]["message"] = "The job has exceeded the maximum execution time of 30m0s"
        self.assertEqual([], self.plan())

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

    def test_replay_does_not_replace_recorded_step_failure_with_newly_available_logs(self):
        self.open_issue()
        self.move(50, [], attempt=2)
        self.logs[1] = "2026-12-23T06:35:12Z   Failed Galaxy.Tests.Case [120 ms]"
        self.assertEqual([], self.plan())

    def test_receipt_for_another_job_does_not_act_as_legacy_record(self):
        self.open_issue()
        body = self.issues[0]["body"]
        self.issues[0]["body"] = body.replace("galaxy-nightly-attempt:50:1:1:",
                                              "galaxy-nightly-attempt:50:1:2:")
        self.move(50, [], attempt=2)
        [(path, alert)] = self.plan()
        self.assertEqual("issues/12/comments", path)
        self.assertIn("galaxy-nightly-attempt:50:1:1:", alert["body"])

    def test_replay_retries_only_unwritten_identities_from_a_partial_job_report(self):
        self.logs[1] = "  Failed Galaxy.Tests.First [40 ms]\n  Failed Galaxy.Tests.Second [20 ms]"
        [(_, first), (_, second)] = self.plan()
        self.assertIn("<!-- galaxy-nightly-attempt:50:1:1:", first["body"])
        self.assertIn("<!-- galaxy-nightly-attempt-ref:50:1:1 -->", second["body"])
        self.issues = [{"number": 12, "state": "open", "body": first["body"], "user": BOT, "labels": []}]
        self.move(50, [], attempt=2)
        self.logs[1] = "  Failed Galaxy.Tests.Refined [40 ms]"
        [(path, retry)] = self.plan()
        self.assertEqual("issues", path)
        self.assertEqual(second["body"].splitlines()[0], retry["body"].splitlines()[0])
        self.assertIn("Galaxy.Tests.Second", retry["body"])
        self.assertNotIn("Galaxy.Tests.Refined", retry["body"])
        self.issues.append({"number": 13, "state": "open", "body": retry["body"], "labels": []})
        self.assertEqual([], self.plan())

    def test_large_job_alert_survives_partial_plan_storage_and_all_bodies_fit(self):
        self.logs[1] = "\n".join(f"  Failed Galaxy.Tests.Case{i}(input: '{'é' * 110}') [40 ms]"
                                 for i in range(300))
        [(path, alert)] = self.plan()
        self.assertEqual("issues", path)
        self.assertEqual(["scheduled-failure", "bug", "P0"], alert["labels"])
        self.assertIn("300 individual failure details omitted", alert["body"])
        chunks = alert["_nightly_plan"]
        self.assertGreater(len(chunks), 1)
        for body in [alert["body"], *chunks]:
            self.assertLess(len(body.encode()), 65_536)
        self.assertNotIn(chunks[0].splitlines()[0], alert["body"])
        attempted = []

        def fake(repo, endpoint, *args, **kwargs):
            payload = kwargs["payload"]
            attempted.append(endpoint)
            self.assertLess(len(payload["body"].encode()), 65_536)
            if endpoint == "issues":
                self.assertNotIn("_nightly_plan", payload)
                self.issues = [{"number": 12, "state": "open", "body": payload["body"], "user": BOT, "labels": []}]
                return '{"number": 12}'
            if len(attempted) == 3:
                raise subprocess.CalledProcessError(1, ["gh", "api"], stderr="chunk write failed")
            self.comments.append({**payload, "user": BOT})
            return "{}"

        with patch("report_scheduled_failure.gh", side_effect=fake), patch("sys.stderr", new_callable=io.StringIO):
            self.assertTrue(publish_writes("example/galaxy", [(path, alert)], stop_on_error=True))
        self.assertEqual(["issues", *(["issues/12/comments"] * len(chunks))], attempted)
        self.assertNotIn(chunks[1], {item["body"] for item in self.comments})
        self.move(50, [], attempt=2)
        original_log = self.logs[1]
        for log in ("", original_log.replace("Galaxy.Tests.Case", "Galaxy.Tests.Different")):
            self.logs[1] = log
            summary, writes, failed = self.plan_result()
            self.assertTrue(failed)
            self.assertEqual([], writes)
            self.assertIn("checksum-valid nightly retry plan", summary)
        self.logs[1] = original_log
        self.assertEqual([("issues/12/comments", {"body": chunks[1]})], self.plan())
        self.comments.append({"body": chunks[1], "user": BOT})
        self.logs[1] = self.logs[1].replace("Galaxy.Tests.Case", "Galaxy.Tests.NewEvidence")
        self.assertEqual([], self.plan())

    def test_incomplete_linux_retry_still_publishes_windows_alert_and_fails(self):
        self.logs[1] = "\n".join(f"  Failed Galaxy.Tests.Case{i} [40 ms]" for i in range(350))
        linux = self.open_issue()
        self.comments = [{"body": linux["_nightly_plan"][0], "user": BOT}]
        self.jobs[(50, 1)].append(job("win-x64 (native)", "failure", job_id=2))
        self.move(50, [], attempt=2)
        self.api_errors["actions/jobs/1/logs"] = subprocess.CalledProcessError(1, ["gh", "api"])
        repository = {"full_name": "example/galaxy"}
        self.current.update(status="completed", conclusion="failure", repository=repository,
                            head_repository=repository, path=".github/workflows/nightly-ci.yml")
        for command in (["--product-nightly"], ["--reconcile", "50", "--source-attempt", "2"]):
            with self.subTest(command=command):
                writes = []

                def fake(repo, path, *args, **kwargs):
                    if path == "actions/runs/50":
                        return json.dumps(self.current)
                    if "payload" in kwargs:
                        writes.append((path, kwargs["payload"]))
                        return '{"number": 13}'
                    return self.fake_gh(repo, path, *args, **kwargs)

                with (patch("report_scheduled_failure.gh", side_effect=fake),
                      patch("sys.argv", ["reporter", *command, "--ref", MAIN]),
                      patch.dict("os.environ", {"GITHUB_REPOSITORY": "example/galaxy", "GITHUB_RUN_ID": "50"}),
                      patch("sys.stdout", new_callable=io.StringIO) as summary,
                      patch("sys.stderr", new_callable=io.StringIO)):
                    self.assertEqual(1, main())
                [(path, alert)] = writes
                self.assertEqual("issues", path)
                self.assertIn("Leg: win-x64", alert["body"])
                self.assertIn("checksum-valid nightly retry plan", summary.getvalue())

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
        self.assert_recorded_without_reopening("51:3")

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

    def test_non_flaky_recovery_uses_latest_leg_execution_across_partial_rerun_attempts(self):
        self.open_issue()
        self.history = [run(51, attempt=2), run(50)]
        self.jobs[(51, 2)] = [job("win-x64 (native)", "success", job_id=512)]
        self.jobs[(51, 1)] = [job("linux-x64 (native)", "success", job_id=511),
                              job("win-x64 (native)", "failure", job_id=513)]
        self.move(50, [job("linux-x64 (native)", "failure")], attempt=2)
        [(_, recorded), (_, clean), close] = self.plan()
        self.assertIn("<!-- galaxy-nightly-bad:50:2 -->", recorded["body"])
        self.assertIn("<!-- galaxy-nightly-clean:51:1 -->", clean["body"])
        self.assertIn("/job/511", clean["body"])
        self.assertEqual(("issues/12", {"state": "closed", "state_reason": "completed"}), close)
        self.issues = []
        [(path, payload)] = self.plan()
        self.assertEqual("issues", path)
        self.assertTrue(payload["_close_on_create"])
        self.assertIn("<!-- galaxy-nightly-clean:51:1 -->", payload["body"])
        self.assertIn("Recovered in [run 51]", payload["body"])
        self.jobs[(51, 2)].append(job("linux-x64 (native)", "cancelled", job_id=514))
        [(path, payload)] = self.plan()
        self.assertNotIn("_close_on_create", payload)

    def test_unrecorded_historical_failure_is_appended_without_reopening(self):
        self.open_issue(state="closed")
        self.comments = [{"body": "<!-- galaxy-nightly-bad:51:1 -->\nStill failing.", "user": BOT},
                         {"body": "<!-- galaxy-nightly-clean:52:1 -->\nClosing.", "user": BOT}]
        self.move(50, [job("linux-x64 (native)", "failure")], attempt=2)
        self.assert_recorded_without_reopening("50:2")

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
        self.assert_recorded_without_reopening("51:3")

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

    def test_console_first_failure_matches_later_trx_evidence(self):
        self.logs[1] = '2026-12-23T06:35:12Z   Failed Galaxy.Tests.Suite.Case(row: "a b") [120 ms]'
        self.open_issue(state="closed")
        self.trx = trx_archive("""<TestRun xmlns="urn:trx"><Results>
            <UnitTestResult testId="test-1" testName="Case(row: &quot;a b&quot;)" outcome="Failed" />
            <UnitTestResult testId="test-2" testName="Other" outcome="Failed" />
            </Results><TestDefinitions>
            <UnitTest id="test-1"><TestMethod className="Galaxy.Tests.Suite" name="Case" /></UnitTest>
            <UnitTest id="test-2"><TestMethod className="Galaxy.Tests.Suite" name="Other" /></UnitTest>
            </TestDefinitions></TestRun>""")
        self.move(50, [job("linux-x64 (native)", "failure", job_id=2, steps=[trx_upload("success")])], attempt=2)
        writes = self.plan()
        self.assertEqual(["issues/12", "issues/12/comments", "issues"], [path for path, _ in writes])
        self.assertIn('Failed test:\n\n    Galaxy.Tests.Suite.Case(row: "a b")', writes[1][1]["body"])
        self.assertIn("Galaxy.Tests.Suite.Other", writes[2][1]["body"])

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
