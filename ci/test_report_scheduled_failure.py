import json
from pathlib import Path
import subprocess
import unittest
from unittest.mock import patch

from report_scheduled_failure import collect, fingerprint, normalize_timeouts, plan, reconcile


FIXTURE = Path(__file__).parent / "fixtures" / "scheduled_failure.json"
REPO = "example/galaxy"
MAIN = "refs/heads/main"
TIMEOUT_ANNOTATION = {"annotation_level": "failure", "path": ".github", "start_line": 1, "title": "",
                      "message": "The job has exceeded the maximum execution time of 30m0s"}
QUEUE_TIMEOUT_MESSAGE = "The job has exceeded the maximum execution time while awaiting a runner for 24h0m0s"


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

    def test_msbuild_count_summaries_do_not_become_the_first_error(self):
        summary = ("Build FAILED.\n\n    0 Warning(s)\n2026-01-01T00:00:00.0000000Z     0 Error(s)\n\n"
                   "Time Elapsed 00:00:12.34\n")
        markers = set()
        for error in ("FAIL: report file was not created", "error MSB4018: The \"Bench\" task failed unexpectedly."):
            with self.subTest(error=error):
                self.logs["13"] = f"{summary}{error}\n##[error]Process completed with exit code 1."
                _, [(_, payload)] = self.report()
                self.assertIn(f"First error:\n\n    {error}\n", payload["body"])
                markers.add(payload["body"].splitlines()[0])
        self.assertEqual(2, len(markers))

        self.logs["15"] = f"Build succeeded.\n    3 Warning(s)\n{summary}##[error]Process completed with exit code 1."
        self.jobs.append({"id": 15, "name": "Run benchmarks / macOS", "conclusion": "failure",
                          "steps": [{"name": "Build fixture", "conclusion": "failure"}]})
        self.assertIn("First error:\n\n    Step failed: Build fixture\n", self.report()[1][1][1]["body"])

    def test_msbuild_compiler_error_beats_its_count_summary(self):
        error = "Program.cs(3,1): error CS1234: Unexpected token [/src/App.csproj]"
        self.logs["13"] = f"    0 Warning(s)\n    1 Error(s)\n{error}\nBuild FAILED.\n"
        _, [(_, payload)] = self.report()
        self.assertIn(f"First error:\n\n    {error}\n", payload["body"])

    def test_all_passed_test_summary_does_not_beat_a_later_failure(self):
        failure = "Galaxy.Tests.ConnectionTests.Connection129IsClosedWithoutBytes [FAIL]"
        failed = "Failed!  - Failed:     2, Passed:   377, Skipped:     0, Total:   379 - Galaxy.Tests.dll"
        for summary in ("Passed!  - Failed:     0, Passed:   379, Skipped:     0, Total:   379, "
                        "Duration: 2 s - Galaxy.Architecture.Tests.dll (net10.0)",
                        "Passed! - Failed: 0, Passed: 12, Skipped: 0, Total: 12 - Galaxy.Tests.dll"):
            with self.subTest(summary=summary):
                self.logs["13"] = f"{summary}\n{failure}\n{failed}\n"
                _, [(_, payload)] = self.report()
                self.assertIn(f"First error:\n\n    {failure}\n", payload["body"])
        self.logs["13"] = f"{failed}\n"
        _, [(_, payload)] = self.report()
        self.assertIn(f"First error:\n\n    {failed}\n", payload["body"])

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

    def test_scheduled_report_ignores_skipped_pinned_jobs_but_reports_a_real_failure(self):
        run = {**self.run_data, "event": "schedule"}
        linux = {**self.jobs[0], "name": "Pinned startup and hot paths (linux-x64)", "conclusion": "skipped"}
        windows = {**self.jobs[1], "name": "Pinned startup and hot paths (win-x64)", "conclusion": "skipped"}
        jobs = [{"name": "Run benchmarks", "conclusion": "skipped"}, linux, windows]

        with patch("report_scheduled_failure.gh") as gh:
            summary, writes = plan(*collect(REPO, 400, MAIN, run, jobs), MAIN)
        gh.assert_not_called()
        self.assertIn("No red jobs.", summary)
        self.assertEqual([], writes)

        linux["conclusion"] = "failure"
        summary, [(path, payload)] = plan(run, jobs, self.logs, [], [], MAIN)
        self.assertEqual("issues", path)
        self.assertEqual(f"Benchmarks: {linux['name']} failed", payload["title"])
        self.assertNotIn(windows["name"], summary)

    def test_watchdog_does_not_file_when_pinned_jobs_are_skipped(self):
        run = {**self.run_data, "id": 400, "status": "completed", "event": "schedule",
               "run_attempt": 1, "workflow_id": 88, "path": ".github/workflows/bench.yml",
               "repository": {"full_name": REPO}, "head_repository": {"full_name": REPO}}
        jobs = [{"name": name, "conclusion": "skipped"} for name in
                ("Run benchmarks", "Pinned startup and hot paths", "Report scheduled failures")]
        for conclusion in ("success", "skipped", "cancelled"):
            with self.subTest(conclusion=conclusion):
                run["conclusion"] = conclusion
                responses = [json.dumps(run)]
                if conclusion == "cancelled":
                    responses.append(json.dumps([{"jobs": jobs}]))
                with patch("report_scheduled_failure.gh", side_effect=responses) as gh:
                    _, writes, failed = reconcile(REPO, 400, 1, MAIN)
                self.assertEqual(len(responses), gh.call_count)
                self.assertEqual([], writes)
                self.assertFalse(failed)

    def test_generic_runner_exit_falls_back_to_failed_step(self):
        self.logs["15"] = "##[error]Process completed with exit code 1."
        self.jobs.append({"id": 15, "name": "Run benchmarks / macOS", "conclusion": "failure",
                          "steps": [{"name": "Run fixture", "conclusion": "failure"}]})
        _, writes = self.report()
        self.assertEqual(2, len(writes))
        self.assertIn("Step failed: Run fixture", writes[1][1]["body"])

    def test_only_job_level_timeout_evidence_converts_a_cancelled_job(self):
        timeout = {**self.jobs[0], "conclusion": "cancelled",
                   "check_run_url": f"https://api.github.com/repos/{REPO}/check-runs/13"}
        self.run_data["conclusion"] = "cancelled"
        self.jobs = [timeout]
        self.logs["13"] = TIMEOUT_ANNOTATION["message"]
        for annotation, red in (({**TIMEOUT_ANNOTATION, "path": "tests.py"}, False),
                                ({**TIMEOUT_ANNOTATION, "message": "The operation was canceled."}, False),
                                (TIMEOUT_ANNOTATION, True)):
            with self.subTest(annotation=annotation):
                with patch("report_scheduled_failure.gh", return_value=json.dumps([[annotation]])) as gh:
                    jobs = list(normalize_timeouts(REPO, [timeout]))
                gh.assert_called_once_with(REPO, "check-runs/13/annotations?per_page=100", "--paginate", "--slurp")
                _, writes = plan(self.run_data, jobs, self.logs, self.previous_jobs, [], MAIN)
                self.assertEqual(int(red), len(writes))
                if red:
                    self.assertIn(TIMEOUT_ANNOTATION["message"], writes[0][1]["body"])
        with patch("report_scheduled_failure.gh") as gh:
            altered = {**timeout, "check_run_url": "https://api.github.com/repos/other/repo/check-runs/13"}
            self.assertEqual([altered], list(normalize_timeouts(REPO, [altered])))
            gh.assert_not_called()

    def test_watchdog_uses_completed_attempt_and_dedupes_a_partial_report(self):
        run = {**self.run_data, "id": 400, "status": "completed", "event": "schedule",
               "conclusion": "failure", "run_attempt": 2, "workflow_id": 88, "path": ".github/workflows/bench.yml",
               "repository": {"full_name": REPO}, "head_repository": {"full_name": REPO}}
        source = [{**self.jobs[0], "conclusion": "cancelled",
                   "check_run_url": f"https://api.github.com/repos/{REPO}/check-runs/13"}]
        reporter = {"name": "Report scheduled failures", "conclusion": "failure"}
        issues, comments = [], []
        seen_attempts = []
        timeout_checks = 0

        def fake_gh(_, path, *args):
            nonlocal timeout_checks
            if path == "actions/runs/400":
                return json.dumps(run)
            if "/attempts/" in path:
                attempt = int(path.split("/")[4])
                seen_attempts.append(attempt)
                return json.dumps([{"jobs": [reporter, {"name": "old leg", "conclusion": "skipped"}]
                                    if attempt == 2 else source}])
            if path.startswith("check-runs/"):
                timeout_checks += 1
                if timeout_checks == 1:
                    raise subprocess.CalledProcessError(1, ["gh"], stderr="temporary API failure")
                return json.dumps([[TIMEOUT_ANNOTATION]])
            if path.startswith("actions/workflows/"):
                return json.dumps([{"workflow_runs": []}])
            if path.startswith("actions/jobs/"):
                return ""
            if path.startswith("issues?"):
                return json.dumps([issues])
            if path.startswith("issues/78/comments?"):
                return json.dumps([comments])
            self.fail(f"unexpected request: {path}")

        with patch("report_scheduled_failure.gh", side_effect=fake_gh):
            self.assertEqual([], reconcile(REPO, 400, 1, MAIN)[1])
            run["head_repository"] = {"full_name": "other/repo"}
            self.assertEqual([], reconcile(REPO, 400, 2, MAIN)[1])
            self.assertEqual([], seen_attempts)
            run["head_repository"] = {"full_name": REPO}
            reporter["conclusion"] = "success"
            self.assertEqual([], reconcile(REPO, 400, 2, MAIN)[1])
            self.assertEqual([2], seen_attempts)
            reporter["conclusion"] = "failure"
            with self.assertRaises(subprocess.CalledProcessError):
                reconcile(REPO, 400, 2, MAIN)
            _, [(path, payload)], failed = reconcile(REPO, 400, 2, MAIN)
            self.assertFalse(failed)
            self.assertEqual("issues", path)
            self.assertIn("<!-- galaxy-sched-attempt:400:1:13 -->", payload["body"])
            issues.append({"number": 78, "user": {"id": 1}, "body": payload["body"].replace(
                "<!-- galaxy-sched-attempt:400:1:13 -->\n", "")})
            _, [(path, comment)], failed = reconcile(REPO, 400, 2, MAIN)
            self.assertFalse(failed)
            self.assertEqual("issues/78/comments", path)
            comments.append({**comment, "user": {"id": 1}})
            self.assertEqual([], reconcile(REPO, 400, 2, MAIN)[1])

    def test_queue_timeout_is_a_distinct_runner_infrastructure_failure(self):
        run = {**self.run_data, "conclusion": "cancelled"}
        cancelled = {**self.jobs[0], "conclusion": "cancelled",
                     "check_run_url": f"https://api.github.com/repos/{REPO}/check-runs/13"}
        markers = []
        for message in (TIMEOUT_ANNOTATION["message"], QUEUE_TIMEOUT_MESSAGE, "The operation was canceled."):
            with patch("report_scheduled_failure.gh",
                       return_value=json.dumps([[{**TIMEOUT_ANNOTATION, "message": message}]])):
                jobs = list(normalize_timeouts(REPO, [cancelled]))
            _, writes = plan(run, jobs, {}, self.previous_jobs, [], MAIN)
            if message == "The operation was canceled.":
                self.assertEqual([], writes)
            else:
                [(_, payload)] = writes
                self.assertIn(message, payload["body"])
                self.assertEqual(message == QUEUE_TIMEOUT_MESSAGE, "awaiting a runner" in payload["title"])
                markers.append(payload["body"].splitlines()[0])
        self.assertNotEqual(*markers)

    def test_attempt_deduplication_does_not_depend_on_logs_being_available(self):
        run = {**self.run_data, "id": 400, "run_attempt": 1, "workflow_id": 88}
        jobs = self.jobs[:1]
        [(_, early)] = plan(run, jobs, {}, [], [], MAIN)[1]
        [(_, late)] = plan(run, jobs, self.logs, [], [], MAIN)[1]
        self.assertNotEqual(early["body"].splitlines()[0], late["body"].splitlines()[0])
        marker = "<!-- galaxy-sched-attempt:400:1:13 -->\n"
        for in_comment in (False, True):
            with self.subTest(in_comment=in_comment):
                issue = {"number": 78, "state": "closed", "user": {"id": 1},
                         "body": early["body"].replace(marker, "") if in_comment else early["body"]}

                def fake_gh(_, path, *args):
                    if path.startswith("issues?"):
                        return json.dumps([[issue]])
                    if in_comment and path.startswith("issues/78/comments?"):
                        return json.dumps([[{"body": marker, "user": {"id": 1}}]])
                    self.fail(f"unexpected request: {path}")

                with patch("report_scheduled_failure.gh", side_effect=fake_gh):
                    self.assertEqual([], plan(*collect(REPO, 400, MAIN, run, jobs), MAIN)[1])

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
            if path == "issues?state=all&labels=scheduled-failure&per_page=100":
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
