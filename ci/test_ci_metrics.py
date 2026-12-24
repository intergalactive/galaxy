import json
import os
from pathlib import Path
import shutil
import subprocess
from tempfile import TemporaryDirectory
import time
from textwrap import dedent
import unittest

from ci_history import aggregate, observe
from ci_metrics import read_phases, trx_summary


ROOT = Path(__file__).resolve().parents[1]
BUDGETS = json.loads((ROOT / "ci/ci-budgets.json").read_text())


class ProductTimingTests(unittest.TestCase):
    def setUp(self):
        artifacts = ROOT / "artifacts"
        artifacts.mkdir(exist_ok=True)
        self.directory = Path(self.enterContext(TemporaryDirectory(prefix="ci-metrics-test-", dir=artifacts)))

    def test_phase_journal_does_not_invent_duration_for_interrupted_phase(self):
        path = self.directory / "phases.jsonl"
        path.write_text('{"cache":"warm"}\n{"phase":"identity","at":1}\n'
                        '{"phase":"build","at":6}\n{"phase":"aot:galaxy-runtime","at":9}\n'
                        '{"phase":"r2r:')
        report = read_phases(path)
        self.assertEqual(["identity", "build", "aot:galaxy-runtime"], [p["name"] for p in report["phases"]])
        self.assertEqual([5, 3, None], [p["seconds"] for p in report["phases"]])
        self.assertEqual("aot:galaxy-runtime", report["unfinished_phase"])
        self.assertEqual(1, report["invalid_markers"])
        self.assertEqual("warm", report["cache"])
        self.assertFalse(report["complete"])

    def test_trx_counts_theory_rows_and_reports_partial_input(self):
        (self.directory / "assembly.trx").write_text("""
          <TestRun xmlns="http://microsoft.com/schemas/VisualStudio/TeamTest/2010">
            <TestDefinitions><UnitTest id="t"><TestMethod className="Suite" name="Theory" />
            </UnitTest></TestDefinitions>
            <Results>
              <UnitTestResult testId="t" testName="Theory(case:secret)" outcome="Passed" duration="00:00:02.5000000" />
              <UnitTestResult testId="t" outcome="Failed" duration="00:01:03.200" />
              <UnitTestResult testId="s" outcome="NotExecuted" />
              <UnitTestResult testId="u" outcome="Timeout" duration="00:00:10" />
            </Results>
          </TestRun>""")
        (self.directory / "incomplete.trx").write_text("<TestRun>")
        report = trx_summary(self.directory)
        self.assertEqual((4, 1, 1, 1, 1, 1, 1), tuple(report[key] for key in
                         ("cases", "passed", "failed", "skipped", "other", "untimed", "malformed")))
        self.assertEqual([{"method": "Suite.Theory", "timed_cases": 2, "seconds": 65.7, "max_seconds": 63.2}],
                         report["slowest_methods"])
        self.assertNotIn("secret", json.dumps(report))

    @unittest.skipUnless(os.name != "nt" and shutil.which("bash"), "Unix shell fixture unavailable")
    def test_unix_product_script_preserves_success_and_failure_status(self):
        self.script_outcome(["bash", str(ROOT / "ci/publish-and-verify.sh")])

    @unittest.skipUnless(os.name != "nt" and shutil.which("pwsh"), "PowerShell Unix fixture unavailable")
    def test_windows_product_script_preserves_success_and_failure_status(self):
        self.script_outcome(["pwsh", "-NoProfile", "-File", str(ROOT / "ci/publish-and-verify.ps1")])

    def script_outcome(self, command):
        for return_code in (0, 7):
            with self.subTest(return_code=return_code):
                work = self.directory / str(return_code)
                work.mkdir()
                (work / "test" / "Fake").mkdir(parents=True)
                (work / "version.props").write_text(
                    "<Project>\n<PropertyGroup>\n<VersionPrefix>1.0.0</VersionPrefix>\n</PropertyGroup>\n</Project>\n")
                git = work / "git"
                git.write_text("#!/usr/bin/env bash\nprintf '%040d\\n' 0\n")
                git.chmod(0o755)
                dotnet = work / "dotnet"
                dotnet.write_text("""#!/usr/bin/env bash
case "$1" in
  msbuild) echo 1.0.0 ;;
  test)
    mkdir -p test/Fake/TestResults
    echo '<TestRun/>' > test/Fake/TestResults/report.trx
    exit "$FAKE_TEST_RC"
    ;;
esac
""")
                dotnet.chmod(0o755)
                env = {**os.environ, "TARGET_RID": "linux-x64", "RUN_PUBLISH": "false",
                       "RUNNER_MODE": "native", "RUN_CONNECTION_TOKEN_PROBE": "false",
                       "EXPECTED_SHA": "0" * 40, "CI_METRICS": "1", "FAKE_TEST_RC": str(return_code),
                       "PATH": f"{work}{os.pathsep}{os.environ['PATH']}"}
                result = subprocess.run(command, cwd=work, env=env, text=True, capture_output=True, timeout=30)
                if return_code and command[0] == "pwsh":
                    self.assertNotEqual(0, result.returncode, result.stdout)
                else:
                    self.assertEqual(return_code, result.returncode, result.stderr)
                self.assertIn("ci-phase: test ", result.stdout)
                report = read_phases(work / "artifacts/ci-metrics/phases.jsonl")
                self.assertEqual(not return_code, report["complete"])
                self.assertEqual("test" if return_code else None, report["failed_phase"])
                self.assertIsNotNone(next(p["seconds"] for p in report["phases"] if p["name"] == "test"))
                self.assertEqual(1, len(list((work / "artifacts/trx/linux-x64").glob("*.trx"))))

    @unittest.skipUnless(os.name != "nt" and shutil.which("bash"), "Unix shell fixture unavailable")
    def test_workflow_summary_uses_headroom_and_publishes_partial_report(self):
        workflow = (ROOT / ".github/workflows/ci-target.yml").read_text()
        step = workflow.split("      - name: Summarize advisory CI metrics\n", 1)[1]
        script = dedent(step.split("        run: |\n", 1)[1].split("\n      - name:", 1)[0])
        (self.directory / "ci").symlink_to(ROOT / "ci", target_is_directory=True)
        output = self.directory / "outputs"
        summary = self.directory / "summary"
        env = {**os.environ, "RUNNER_OS": "Linux", "RID": "linux-x64", "PLAN_REASON": "pr-fallback",
               "GITHUB_OUTPUT": str(output), "GITHUB_STEP_SUMMARY": str(summary)}
        for cutoff in ("invalid", "0", str(int(time.time()) + 600)):
            subprocess.run(["bash", "-e", "-c", script], cwd=self.directory, check=True, capture_output=True,
                           timeout=15, env={**env, "CI_METRICS_CUTOFF": cutoff})
            if cutoff in ("invalid", "0"):
                self.assertFalse(output.exists())
            else:
                self.assertEqual("available=true\n", output.read_text())
                report = json.loads((self.directory / "artifacts/ci-metrics/report.json").read_text())
                self.assertFalse(report["complete"])
                self.assertEqual("pr-fallback", report["plan"])
                self.assertIn("0 report(s)", summary.read_text())


class HistoryTests(unittest.TestCase):
    run_info = {"id": 42, "event": "pull_request", "created_at": "2026-12-24T05:00:00Z", "head_sha": "head"}

    @staticmethod
    def job(name, outcome="success", started=True, end="2026-12-24T05:21:00Z"):
        return {
            "name": name, "conclusion": outcome, "created_at": "2026-12-24T05:01:00Z",
            "started_at": "2026-12-24T05:02:00Z", "completed_at": end,
            "steps": [{"name": "Build and test", "started_at": "2026-12-24T05:02:00Z",
                       "completed_at": "2026-12-24T05:20:00Z", "conclusion": outcome}] if started else [],
        }

    def test_separates_queue_time_failures_and_retry_work(self):
        seen = set()
        linux = self.job("Build and test linux-x64 / linux-x64 (native)")
        red = self.job("Build and test win-x64 / win-x64 (native)", "failure")
        cancelled = self.job("Build and test osx-arm64 / osx-arm64 (native)", "cancelled", started=False)
        first = observe(self.run_info, 1, [linux, red, cancelled, self.job("gate", "failure")], {}, seen)
        self.assertEqual(60, first["native"]["linux-x64"]["queue_seconds"])
        self.assertIsNone(first["native"]["osx-arm64"]["runner_seconds"])
        self.assertEqual(2280, first["native_seconds"])
        self.assertEqual(1260, first["gate_wall_seconds"])
        self.assertEqual(red["name"], first["first_bad"]["job"])
        retried = self.job(red["name"], end="2026-12-24T05:25:00Z")
        replay = observe(self.run_info, 2, [linux, retried, self.job("gate")], {}, seen)
        self.assertIsNone(replay["gate_wall_seconds"])
        self.assertIsNone(replay["native"]["linux-x64"]["runner_seconds"])
        self.assertEqual(1380, replay["retry_native_seconds"])
        data = aggregate([first, replay], BUDGETS)
        self.assertEqual(1, len(data["non_green_attempts"]))
        self.assertEqual([], data["comparable_cohorts"])

    def test_budgets_compare_only_first_attempts_with_matching_reports(self):
        rids = ("linux-x64", "linux-musl-arm64", "win-x64")
        jobs = [self.job(f"Build and test {rid} / {rid} (native)") for rid in rids] + [self.job("gate")]
        reports = {(42, 1, rid): {"head_sha": "head", "sha": "merge", "plan": "pr-verified-reduced", "cache": "cold",
                                  "publish": True, "ceiling_seconds": 1800, "complete": True,
                                  "phases": [{"name": "test", "seconds": 700}],
                                  "tests": {"cases": 120, "skipped": 10}, "unfinished_phase": None}
                   for rid in rids}
        row = observe(self.run_info, 1, jobs, reports, set())
        self.assertTrue(row["comparable"])
        sample = aggregate([row], BUDGETS)
        self.assertEqual("insufficient-samples", sample["comparable_cohorts"][0]["advisory_budget"]["p90_gate"]["status"])
        enough = aggregate([row] * 30, BUDGETS)
        cohort = enough["comparable_cohorts"][0]
        self.assertEqual({"n": 30, "p50": 3420, "p90": 3420, "p95": 3420}, cohort["native_seconds"])
        self.assertEqual("within", cohort["advisory_budget"]["p50_native"]["status"])
        self.assertEqual(700, enough["per_rid"][0]["phase_seconds"]["test"]["p95"])
        reports[(42, 1, "linux-x64")]["head_sha"] = "stale"
        self.assertFalse(observe(self.run_info, 1, jobs, reports, set())["comparable"])


if __name__ == "__main__":
    unittest.main()
