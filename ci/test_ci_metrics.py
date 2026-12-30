from contextlib import redirect_stderr
from io import StringIO
import json
import os
from pathlib import Path
import shutil
import subprocess
from tempfile import TemporaryDirectory
import time
from textwrap import dedent
import unittest

from checkpoint_p02 import RIDS
from ci_history import aggregate, load_reports, observe
from ci_metrics import phase_sequence, read_phases, trx_summary


ROOT = Path(__file__).resolve().parents[1]
BUDGETS = json.loads((ROOT / "ci/ci-budgets.json").read_text())
HEAD = "a" * 40


def timing_report():
    return {"version": 1, "rid": "linux-x64", "run": "42", "attempt": "1", "head_sha": HEAD,
            "cache": "cold", "complete": True, "phases": [{"name": "test", "seconds": 700}],
            "tests": {"cases": 120, "skipped": 10}, "unfinished_phase": None}


class ProductTimingTests(unittest.TestCase):
    def setUp(self):
        artifacts = ROOT / "artifacts"
        artifacts.mkdir(exist_ok=True)
        self.directory = Path(self.enterContext(TemporaryDirectory(prefix="ci-metrics-test-", dir=artifacts)))

    def test_metrics_match_partial_publish_overrides_and_default_probe(self):
        output = self.directory / "artifacts/ci-metrics"
        output.mkdir(parents=True)
        env = {key: value for key, value in os.environ.items()
               if not key.startswith("RUN_PUBLISH") and key != "RUN_CONNECTION_TOKEN_PROBE"}
        for rid, probe in (("linux-x64", True), ("linux-arm64", False)):
            with self.subTest(rid=rid):
                phases = phase_sequence(rid, True, ("r2r",), probe)
                (output / "phases.jsonl").write_text("".join(
                    json.dumps({"phase": phase, "at": index}) + "\n" for index, phase in enumerate(phases, 1)))
                subprocess.run(["python3", str(ROOT / "ci/ci_metrics.py"), rid], cwd=self.directory,
                               env={**env, "RUN_PUBLISH_AOT": "false", "RUNNER_MODE": "native"},
                               check=True, capture_output=True)
                report = json.loads((output / "report.json").read_text())
                self.assertEqual(["r2r"], report["publish_forms"])
                self.assertTrue(report["complete"], report)

    def test_metrics_report_the_sample_sha_for_a_dispatch(self):
        dispatch = "b" * 40
        for checkout, expected in ((HEAD, HEAD), ("", dispatch)):
            with self.subTest(checkout=checkout):
                subprocess.run(["python3", str(ROOT / "ci/ci_metrics.py"), "linux-x64"], cwd=self.directory,
                               env={**os.environ, "GITHUB_SHA": dispatch, "EXPECTED_SHA": checkout,
                                    "CI_HEAD_SHA": expected},
                               check=True, capture_output=True)
                report = json.loads((self.directory / "artifacts/ci-metrics/report.json").read_text())
                self.assertEqual((expected, expected), (report["sha"], report["head_sha"]))

    def test_phase_journal_does_not_invent_duration_for_interrupted_phase(self):
        path = self.directory / "phases.jsonl"
        path.write_text('{"cache":"warm"}\n{"phase":"identity","at":1}\n'
                        '{"phase":"build","at":6}\n{"phase":"aot:galaxy-runtime","at":9}\n'
                        '{"phase":"r2r:')
        report = read_phases(path, phase_sequence("linux-x64", True, ("aot", "r2r"), True))
        self.assertEqual(["identity", "build", "aot:galaxy-runtime"], [p["name"] for p in report["phases"]])
        self.assertEqual([5, None, None], [p["seconds"] for p in report["phases"]])
        self.assertEqual("aot:galaxy-runtime", report["unfinished_phase"])
        self.assertEqual(1, report["invalid_markers"])
        self.assertEqual("warm", report["cache"])
        self.assertFalse(report["complete"])

    def test_missing_catalog_never_turns_build_and_catalog_into_build_time(self):
        path = self.directory / "phases.jsonl"
        markers = (("identity", 1), ("build", 6), ("test", 90), ("test_evidence", 120), ("done", 122))
        path.write_text("".join(json.dumps({"phase": phase, "at": at}) + "\n" for phase, at in markers))
        report = read_phases(path, phase_sequence("linux-x64", True, (), False))
        self.assertFalse(report["complete"])
        self.assertEqual(["catalog"], report["missing_phases"])
        self.assertEqual({"identity": 5, "build": None, "test": 30, "test_evidence": 2},
                         {p["name"]: p["seconds"] for p in report["phases"]})

    def test_build_detail_clips_activity_and_counts_overlapping_work_once(self):
        path = self.directory / "phases.jsonl"
        path.write_text('{"sdk":"11.0.101","image":"ubuntu24-20261229"}\n'
                        '{"phase":"identity","at":95}\n{"phase":"build","at":100}\n'
                        '{"restore":"start","at":101}\n{"restore":"end","at":102}\n'
                        '{"restore":"end","at":104}\n{"phase":"catalog","at":112}\n'
                        '{"phase":"test","at":120}\n{"phase":"failed:test","at":130}\n')
        (self.directory / "activity.txt").write_text(
            "105\n107 clock_fixture generator\n109 clock_fixture\n111\n113\n"
            "120 jit_fixture\n122 aot_fixture ilc\n124 aot_fixture\n"
            "125 unexpected command line ignored\n129 crossgen\n131\n")
        report = read_phases(path, phase_sequence("linux-x64", True, (), False))
        detail = report["build_detail"]
        self.assertEqual(("11.0.101", "ubuntu24-20261229", 3),
                         (detail["sdk"], detail["image"], detail["initial_restore_seconds"]))
        self.assertEqual({"sampled_seconds": 7, "classified_seconds": 4, "overlap_seconds": 2,
                          "activity_seconds": {"clock_fixture": 4, "generator": 2}}, detail["scopes"]["build"])
        self.assertEqual({"sampled_seconds": 5, "classified_seconds": 5, "overlap_seconds": 2,
                          "activity_seconds": {"jit_fixture": 1, "aot_fixture": 3, "ilc": 2, "crossgen": 1}},
                         detail["scopes"]["test"])
        self.assertEqual("test", report["failed_phase"])
        self.assertNotIn("command line", json.dumps(report))

    def test_interrupted_build_has_no_invented_restore_or_activity_duration(self):
        path = self.directory / "phases.jsonl"
        path.write_text('{"phase":"identity","at":95}\n{"phase":"build","at":100}\n'
                        '{"restore":"start","at":101}\n{"restore":"end","at":104}\n')
        (self.directory / "activity.txt").write_text("105 clock_fixture\n107 clock_fixture\n")
        report = read_phases(path, phase_sequence("linux-x64", True, (), False))
        self.assertIsNone(report["build_detail"]["initial_restore_seconds"])
        self.assertEqual({}, report["build_detail"]["scopes"])
        self.assertEqual("build", report["unfinished_phase"])

    @unittest.skipUnless(os.name != "nt" and shutil.which("bash"), "Unix shell fixture unavailable")
    def test_unix_sampler_only_exports_allowlisted_descendant_activity(self):
        source = (ROOT / "ci/publish-and-verify.sh").read_text()
        sampler = source.split("sample_build_activity() {", 1)[1].split("\n}\n", 1)[0]
        program = "sample_build_activity() {" + sampler + "\n}\n" + """
ps() {
    cat <<ROWS
900001 $$ /usr/local/bin/dotnet build Galaxy.slnx -c Release
900002 900001 dotnet build ../TestChildFixture.gsproj -c Debug
900003 $$ dotnet msbuild ReflectionFixture.gsproj -t:IlcCompile
900004 900003 /opt/compiler/ilc @secret.rsp
900005 $$ dotnet /foo/crossgen2.dll
900006 900001 dotnet /bin/Galaxy.SchemaGen.dll bundle --schema-dir private
900007 $$ dotnet build Fixture.gsproj -c Release
900008 1 dotnet publish Unrelated.gsproj -p:PublishAot=true
ROWS
}
date() { echo 123; }
sleep() { return 1; }
sample_build_activity "$$"
"""
        output = subprocess.check_output(["bash", "-euo", "pipefail", "-c", program], text=True)
        self.assertEqual({"123", "clock_fixture", "aot_fixture", "ilc", "crossgen", "generator", "jit_fixture"},
                         set(output.split()))

    def test_load_reports_keeps_valid_data_when_neighbors_are_truncated_or_invalid(self):
        valid = self.directory / "valid"
        valid.mkdir()
        (valid / "report.json").write_text(json.dumps(timing_report()))
        truncated = self.directory / "truncated"
        truncated.mkdir()
        (truncated / "report.json").write_text('{"version":1,"rid":')
        invalid = self.directory / "invalid"
        invalid.mkdir()
        (invalid / "report.json").write_text(json.dumps({**timing_report(), "rid": "win-x64", "phases": [None]}))
        with redirect_stderr(StringIO()) as stderr:
            reports = load_reports(self.directory, {"42"})
        self.assertEqual({(42, 1, "linux-x64"): timing_report()}, reports)
        self.assertIn(str(truncated / "report.json"), stderr.getvalue())
        self.assertIn(str(invalid / "report.json"), stderr.getvalue())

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
        self.assertEqual(4, report["assemblies"][0]["cases"])
        self.assertEqual(3, report["assemblies"][0]["test_ids"])
        self.assertNotIn("secret", json.dumps(report))

    @unittest.skipUnless(os.name != "nt" and shutil.which("bash"), "Unix shell fixture unavailable")
    def test_unix_product_script_preserves_success_and_failure_status(self):
        self.script_outcome(["bash", str(ROOT / "ci/publish-and-verify.sh")])

    @unittest.skipUnless(os.name != "nt" and shutil.which("bash"), "Unix shell fixture unavailable")
    def test_unix_workers_fall_back_when_cpu_count_is_small_or_unknown(self):
        self.script_outcome(["bash", str(ROOT / "ci/publish-and-verify.sh")], rid="linux-arm64",
                            cases=((0, 3, 1), (0, None, 1)))

    @unittest.skipUnless(os.name != "nt" and shutil.which("bash"), "Unix shell fixture unavailable")
    def test_worker_count_respects_cgroup_v1_and_v2_limits(self):
        scenarios = (
            ("unlimited", "0::/\n", "/", 2, {"cpu.max": "max 100000"}, 8, 2),
            ("nested-v2", "0::/parent/leaf\n", "/", 2,
             {"parent/cpu.max": "399999 100000", "parent/leaf/cpu.max": "max 100000"}, 8, 1),
            ("private-v2", "0::/\n", "/", 2, {"cpu.max": "400000 100000"}, 8, 2),
            ("subtree-v2", "0::/tenant name/container\n", "/tenant name", 2,
             {"container/cpu.max": "200000 100000"}, 8, 1),
            ("v1", "4:cpu,cpuacct:/container\n", "/", 1, {"container/cpu.cfs_quota_us": "200000",
             "container/cpu.cfs_period_us": "100000"}, 8, 1),
            ("subtree-v1", "4:cpu:/docker/container\n", "/docker/container", 1,
             {"cpu.cfs_quota_us": "200000", "cpu.cfs_period_us": "100000"}, 8, 1),
            ("unmapped", "0::/tenant-other/container\n", "/tenant", 2, {}, 8, 1),
            ("affinity", "0::/\n", "/", 2, {"cpu.max": "800000 100000"}, 3, 1),
            ("macos", "", "/", 2, {}, None, 2),
        )
        for name, membership, mount_root, version, files, cores, workers in scenarios:
            with self.subTest(name=name):
                work = self.directory / name
                work.mkdir()
                (work / "membership").write_text(membership)
                mount = work / "mounted cpu controller"
                mount.mkdir()
                fs = "cgroup2 cgroup rw" if version == 2 else "cgroup cgroup rw,cpu,cpuacct"
                root_field = mount_root.replace(" ", r"\040")
                mount_field = str(mount).replace(" ", r"\040")
                (work / "mountinfo").write_text(f"10 5 0:16 {root_field} {mount_field} ro - {fs}\n")
                for relative, value in files.items():
                    path = mount / relative
                    path.parent.mkdir(parents=True, exist_ok=True)
                    path.write_text(value + "\n")
                count = f"echo {cores}" if cores is not None else "exit 1"
                for probe, body in (("nproc", 'if [ -n "$OMP_NUM_THREADS$OMP_THREAD_LIMIT" ]; then echo 1; '
                                     f"else {count}; fi"),
                                    ("sysctl", "echo 4")):
                    script = work / probe
                    script.write_text(f"#!/bin/sh\n{body}\n")
                    script.chmod(0o755)
                result = subprocess.check_output(
                    ["bash", "-euc", 'source "$1"; test_worker_count "$2" "$3"', "test",
                     ROOT / "ci/test-worker-count.sh", work / "mountinfo", work / "membership"],
                    env={**os.environ, "PATH": f"{work}{os.pathsep}{os.environ['PATH']}",
                         "OMP_NUM_THREADS": "1", "OMP_THREAD_LIMIT": "1"},
                    text=True, timeout=10)
                self.assertEqual(str(workers), result.strip())

    @unittest.skipUnless(os.name != "nt" and shutil.which("pwsh"), "PowerShell Unix fixture unavailable")
    def test_windows_product_script_preserves_success_and_failure_status(self):
        command = ["pwsh", "-NoProfile", "-File", str(ROOT / "ci/publish-and-verify.ps1")]
        self.script_outcome(command, rid="win-x64", cases=((0, 3, 1), (0, 4, 1), (7, 4, 1)))
        self.script_outcome(command, rid="win-arm64", cases=((0, 8, 1),))

    def script_outcome(self, command, rid="linux-x64", cases=((0, 4, None), (7, 4, None))):
        for return_code, cores, workers in cases:
            with self.subTest(return_code=return_code, cores=cores):
                work = self.directory / f"{rid}-{return_code}-{cores}"
                work.mkdir()
                (work / "test").mkdir()
                (work / "version.props").write_text(
                    "<Project>\n<PropertyGroup>\n<VersionPrefix>1.0.0</VersionPrefix>\n</PropertyGroup>\n</Project>\n")
                git = work / "git"
                git.write_text("#!/usr/bin/env bash\nprintf '%040d\\n' 0\n")
                git.chmod(0o755)
                for probe, var in (("nproc", "FAKE_CORES"), ("sysctl", "FAKE_SYSCTL_CORES")):
                    script = work / probe
                    script.write_text(f"#!/usr/bin/env bash\n[[ -n \"${var}\" ]] || exit 1\nprintf '%s\\n' \"${var}\"\n")
                    script.chmod(0o755)
                dotnet = work / "dotnet"
                dotnet.write_text("""#!/usr/bin/env bash
case "$1" in
  --version) echo 11.0.101 ;;
  msbuild) echo 1.0.0 ;;
  build)
    printf '%s\\n' 'Determining projects to restore...' 'Restored Galaxy.slnx (in 1 s).' \\
      'Output -> example.dll' 'Determining projects to restore...' 'Restored nested (in 1 s).'
    ;;
  test)
    printf '%s\\n' "$@" > test-args
    for project in First Second; do
        mkdir -p "test/$project/TestResults/hang"
        echo '<TestRun/>' > "test/$project/TestResults/report.trx"
        if [ "$FAKE_TEST_RC" -ne 0 ]; then
            echo '<Sequence/>' > "test/$project/TestResults/hang/Sequence_report.xml"
        fi
    done
    exit "$FAKE_TEST_RC"
    ;;
esac
""")
                dotnet.chmod(0o755)
                env = {**os.environ, "TARGET_RID": rid, "RUN_PUBLISH": "false",
                       "RUNNER_MODE": "native", "RUN_CONNECTION_TOKEN_PROBE": "false",
                       "EXPECTED_SHA": "0" * 40, "CI_METRICS": "1", "FAKE_TEST_RC": str(return_code),
                       "FAKE_CORES": "" if cores is None else str(cores), "FAKE_SYSCTL_CORES": "",
                       "DOTNET_PROCESSOR_COUNT": "" if cores is None else str(cores),
                       "PATH": f"{work}{os.pathsep}{os.environ['PATH']}"}
                result = subprocess.run(command, cwd=work, env=env, text=True, capture_output=True, timeout=30)
                if return_code and command[0] == "pwsh":
                    self.assertNotEqual(0, result.returncode, result.stdout)
                    self.assertIn(f"dotnet test failed with exit code {return_code}", result.stderr)
                else:
                    self.assertEqual(return_code, result.returncode, result.stderr)
                self.assertIn("ci-phase: test ", result.stdout)
                args = (work / "test-args").read_text().splitlines()
                worker_arg = [arg for arg in args if arg.startswith("-m:")]
                if workers is None:
                    self.assertIn(worker_arg, (["-m:1"], ["-m:2"]))
                else:
                    self.assertEqual([f"-m:{workers}"], worker_arg)
                self.assertIn("--no-build", args)
                self.assertEqual("10m", args[args.index("--blame-hang-timeout") + 1])
                report = read_phases(work / "artifacts/ci-metrics/phases.jsonl",
                                     phase_sequence(rid, True, (), False))
                self.assertEqual(not return_code, report["complete"])
                self.assertEqual("test" if return_code else None, report["failed_phase"])
                self.assertIsNotNone(next(p["seconds"] for p in report["phases"] if p["name"] == "test"))
                self.assertEqual("11.0.101", report["build_detail"]["sdk"])
                self.assertIsNotNone(report["build_detail"]["initial_restore_seconds"])
                journal = (work / "artifacts/ci-metrics/phases.jsonl").read_text()
                self.assertEqual(1, journal.count('"restore":"end"'))
                self.assertIn("Restored nested", result.stdout)
                evidence = work / f"artifacts/trx/{rid}"
                self.assertEqual({f"{name}-results-{rid}.trx" for name in ("First", "Second")},
                                 {p.name for p in evidence.glob("*.trx")})
                self.assertEqual({"First-Sequence_report.xml", "Second-Sequence_report.xml"} if return_code else set(),
                                 {p.name for p in evidence.glob("*.xml")})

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


class JobBudgetTests(unittest.TestCase):
    @staticmethod
    def budget_expressions():
        workflow = (ROOT / ".github/workflows/ci-target.yml").read_text()
        expressions = []
        for key in ("    timeout-minutes: >-\n", "      CI_JOB_TIMEOUT_MINUTES: >-\n"):
            body = workflow.split(key, 1)[1].split("}}", 1)[0]
            expressions.append(" ".join(body.split()).removeprefix("${{ "))
        return expressions

    @staticmethod
    def evaluate(expression, rid, event, r2r):
        # Python's and/or return operands like GitHub's &&/||, so a token rewrite is a faithful evaluator here.
        python = expression.replace("&&", " and ").replace("||", " or ")
        target = type("Target", (), {"rid": rid})
        scope = {"fromJSON": lambda value: target if value is None else json.loads(value),
                 "contains": lambda items, item: item in items,
                 "inputs": type("Inputs", (), {"target": None, "run_publish_r2r": r2r}),
                 "github": type("GitHub", (), {"event_name": event})}
        return eval(python, scope)

    def test_job_ceiling_and_advisory_budget_agree_for_every_target(self):
        timeout, advisory = self.budget_expressions()
        self.assertEqual(timeout, advisory)
        expected = {
            "linux-x64": (55, 55, 55), "linux-musl-x64": (55, 55, 55),
            "linux-arm64": (45, 45, 45), "linux-musl-arm64": (45, 45, 45),
            "osx-arm64": (45, 55, 55), "win-arm64": (45, 45, 55), "win-x64": (55, 55, 70),
        }
        self.assertEqual(set(RIDS), set(expected))
        for rid, (pull_request, without_r2r, with_r2r) in expected.items():
            for event, r2r, minutes in (("pull_request", True, pull_request), ("pull_request", False, pull_request),
                                        ("push", False, without_r2r), ("push", True, with_r2r),
                                        ("merge_group", True, with_r2r), ("schedule", True, with_r2r)):
                with self.subTest(rid=rid, event=event, r2r=r2r):
                    self.assertEqual(minutes, self.evaluate(timeout, rid, event, r2r))

    @unittest.skipUnless(os.name != "nt" and shutil.which("bash"), "Unix shell fixture unavailable")
    def test_advisory_cutoffs_follow_the_selected_budget(self):
        workflow = (ROOT / ".github/workflows/ci-target.yml").read_text()
        step = workflow.split("and advisory cutoffs\n", 1)[1]
        script = dedent(step.split("        run: |\n", 1)[1].split("\n      - name:", 1)[0])
        (ROOT / "artifacts").mkdir(exist_ok=True)
        with TemporaryDirectory(prefix="ci-budget-test-", dir=ROOT / "artifacts") as directory:
            env_file = Path(directory) / "env"
            start = int(time.time())
            subprocess.run(["bash", "-e", "-c", script], check=True, timeout=10,
                           env={**os.environ, "CI_JOB_TIMEOUT_MINUTES": "70", "GITHUB_ENV": str(env_file)})
            cutoffs = dict(line.split("=", 1) for line in env_file.read_text().splitlines())
        self.assertAlmostEqual(start + 63 * 60, int(cutoffs["STARTUP_PROBE_CUTOFF"]), delta=5)
        self.assertAlmostEqual(start + 67 * 60, int(cutoffs["CI_METRICS_CUTOFF"]), delta=5)


class HistoryTests(unittest.TestCase):
    run_info = {"id": 42, "event": "pull_request", "created_at": "2026-12-24T05:00:00Z", "head_sha": HEAD}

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

    def test_retry_executed_rids_exclude_inherited_jobs(self):
        seen = set()
        linux = self.job("Build and test linux-x64 / linux-x64 (native)")
        red = self.job("Build and test win-x64 / win-x64 (native)", "failure")
        first = observe(self.run_info, 1, [linux, red, self.job("gate", "failure")], {}, seen)
        self.assertEqual(["linux-x64", "win-x64"], first["executed_rids"])
        retried = self.job(red["name"], end="2026-12-24T05:25:00Z")
        replay = observe(self.run_info, 2, [linux, retried, self.job("gate")], {}, seen)
        self.assertEqual(["win-x64"], replay["executed_rids"])

    def product_job(self, rid, plan, end="2026-12-24T05:21:00Z"):
        job = self.job(f"Build and test {rid} / {rid} (native)", end=end)
        job["steps"] += [
            {"name": f"CI cohort ({plan}, 30 min) and advisory cutoffs", "conclusion": "success"},
            {"name": "Upload published executables (Windows)" if rid.startswith("win-")
             else "Upload published executables (Unix tar.gz preserving +x mode)", "conclusion": "success"},
        ]
        return job

    def test_budget_counts_are_independent_of_artifact_identity(self):
        rids = ("linux-x64", "linux-musl-arm64", "win-x64")
        jobs = [self.product_job(rid, "pr-verified-reduced") for rid in rids] + [self.job("gate")]
        reports = {(42, 1, rid): {**timing_report(), "rid": rid} for rid in rids}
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
        stale = observe(self.run_info, 1, jobs, reports, set())
        self.assertTrue(stale["comparable"])
        self.assertEqual({}, stale["native"]["linux-x64"]["phases"])

    def test_activity_cohorts_and_job_accounting_do_not_add_child_intervals(self):
        rid = "linux-x64"
        jobs = [self.product_job(rid, "pr-verified-full"), self.job("gate")]
        report = {**timing_report(), "phases": [{"name": "build", "seconds": 200}, {"name": "test", "seconds": 700}],
                  "tests": {"cases": 120, "skipped": 10, "assemblies":
                            [{"report": "Example-results-linux-x64", "test_ids": 90}]},
                  "build_detail": {"sdk": "11.0.101", "image": "ubuntu24-20261229", "test_tier": "full",
                                   "connection_probe": True, "initial_restore_seconds": 20,
                                   "scopes": {"build": {"sampled_seconds": 100, "classified_seconds": 40,
                                                        "overlap_seconds": 30, "activity_seconds":
                                                        {"clock_fixture": 40, "generator": 30}},
                                              "test": {"sampled_seconds": 701, "classified_seconds": 5,
                                                       "overlap_seconds": 0, "activity_seconds": {"ilc": 5}}}}}
        row = observe(self.run_info, 1, jobs, {(42, 1, rid): report}, set())
        leg = row["native"][rid]
        self.assertEqual(240, leg["unassigned_runner_seconds"])
        self.assertNotIn("test:ilc", leg["build_detail"]["seconds"])
        legacy = observe(self.run_info, 1, jobs, {(42, 1, rid): timing_report()}, set())
        metrics = aggregate([row, legacy], BUDGETS)["per_rid"][0]
        self.assertEqual(90, metrics["suite_test_ids"]["Example-results-linux-x64"]["p50"])
        cohort = metrics["build_activity_by_environment"]
        self.assertEqual(1, len(cohort))
        self.assertEqual("ubuntu24-20261229", cohort[0]["image"])
        self.assertEqual({"n": 1, "p50": 40, "p90": 40, "p95": 40}, cohort[0]["seconds"]["build:classified"])

    def test_slow_rid_without_timing_artifact_is_included_in_full_budget(self):
        jobs = [self.product_job(rid, "pr-verified-full") for rid in RIDS] + [self.job("gate")]
        slow_jobs = [self.product_job(rid, "pr-verified-full", end="2026-12-24T05:30:00Z")
                     if rid == "linux-x64" else job for rid, job in zip(RIDS, jobs)] + [self.job("gate")]
        reports = {(42, 1, rid): {**timing_report(), "rid": rid} for rid in RIDS}
        quick = observe(self.run_info, 1, jobs, reports, set())
        slow = observe(self.run_info, 1, slow_jobs,
                       {key: value for key, value in reports.items() if key[2] != "linux-x64"}, set())
        data = aggregate([quick] * 26 + [slow] * 4, BUDGETS)
        linux = next(row for row in data["per_rid"] if row["rid"] == "linux-x64")
        self.assertEqual({"n": 30, "p50": 1140, "p90": 1680, "p95": 1680}, linux["runner_seconds"])
        self.assertEqual({"target_seconds": 1440, "status": "over"}, linux["advisory_p90"])
        self.assertEqual(26, linux["phase_seconds"]["test"]["n"])
        self.assertEqual([], data["unclassifiable_attempts"])

    def test_unknown_cohort_metadata_is_listed_without_discarding_elapsed_time(self):
        jobs = [self.job("Build and test linux-x64 / linux-x64 (native)"), self.job("gate")]
        row = observe(self.run_info, 1, jobs, {}, set())
        data = aggregate([row], BUDGETS)
        self.assertEqual({"publish": ["linux-x64"], "ceiling_seconds": ["linux-x64"]},
                         data["unclassifiable_attempts"][0]["missing"])
        self.assertIsNone(data["comparable_cohorts"][0]["published"])
        self.assertEqual(1140, data["comparable_cohorts"][0]["native_seconds"]["p90"])

    def test_missing_ceiling_keeps_elapsed_distributions_but_not_budget_samples(self):
        for rids in (("linux-x64", "linux-musl-arm64", "win-x64"), RIDS):
            with self.subTest(rids=rids):
                jobs = [self.product_job(rid, "pr-legacy") for rid in rids] + [self.job("gate")]
                jobs[1]["steps"].pop(1)
                rows = [observe({**self.run_info, "id": run_id}, 1, jobs, {}, set())
                        for run_id in range(BUDGETS["minimum_samples"])]
                data = aggregate(rows, BUDGETS)
                cohort = data["comparable_cohorts"][0]
                self.assertEqual({"ceiling_seconds": [rids[1]]}, data["unclassifiable_attempts"][0]["missing"])
                self.assertEqual(len(rows), cohort["gate_wall_seconds"]["n"])
                self.assertEqual(len(rows), cohort["native_seconds"]["n"])
                if len(rids) == 3:
                    self.assertEqual(["insufficient-samples"] * 2,
                                     [budget["status"] for budget in cohort["advisory_budget"].values()])
                else:
                    known = next(rid for rid in data["per_rid"] if rid["rid"] == rids[0])
                    self.assertEqual(len(rows), known["runner_seconds"]["n"])
                    self.assertEqual("insufficient-samples", known["advisory_p90"]["status"])

    def test_retired_rid_splits_gate_wall_cohorts_without_charging_runner_time(self):
        supported = [self.product_job(rid, "push") for rid in RIDS]
        push = {**self.run_info, "event": "push"}
        retired = self.product_job("osx-x64", "push", end="2026-12-24T05:43:00Z")
        before = observe(push, 1, [*supported, retired, self.job("gate", end="2026-12-24T05:44:00Z")], {}, set())
        after = observe(push, 1, [*supported, {**retired, "conclusion": "skipped"}, self.job("gate")], {}, set())
        aggregate_data = aggregate([before, after], BUDGETS)
        with_intel = next(row for row in aggregate_data["comparable_cohorts"] if "osx-x64" in row["executed_rids"])
        without_intel = next(row for row in aggregate_data["comparable_cohorts"] if "osx-x64" not in row["executed_rids"])
        self.assertEqual({"n": 1, "p50": 2640, "p90": 2640, "p95": 2640}, with_intel["gate_wall_seconds"])
        self.assertEqual({"n": 1, "p50": 1260, "p90": 1260, "p95": 1260}, without_intel["gate_wall_seconds"])
        self.assertEqual(with_intel["native_seconds"], without_intel["native_seconds"])
        self.assertEqual(1140 * len(RIDS), with_intel["native_seconds"]["p90"])
        self.assertEqual(set(RIDS), {row["rid"] for row in aggregate_data["per_rid"]})

    def test_wire_selection_splits_gate_wall_but_not_per_rid_cohorts(self):
        jobs = [self.product_job(rid, "pr-verified-reduced")
                for rid in ("linux-x64", "linux-musl-arm64", "win-x64")]
        skipped = observe(self.run_info, 1, [*jobs, self.job("Wire conformance", "skipped"),
                                            self.job("gate")], {}, set())
        selected = observe(self.run_info, 1, [*jobs, self.job("Wire conformance"),
                                             self.job("gate", end="2026-12-24T05:25:00Z")], {}, set())
        unknown = observe(self.run_info, 1, [*jobs, self.job("gate")], {}, set())
        self.assertEqual([False, True, None], [row["wire_selected"] for row in (skipped, selected, unknown)])
        data = aggregate([skipped, selected, unknown], BUDGETS)
        self.assertEqual({False: 1260, True: 1500, None: 1260},
                         {row["wire_selected"]: row["gate_wall_seconds"]["p90"]
                          for row in data["comparable_cohorts"]})
        self.assertEqual([3, 3, 3], [row["runner_seconds"]["n"] for row in data["per_rid"]])

    def test_artifact_independent_publish_form_cohorts_do_not_pool_different_work(self):
        baseline = self.product_job("linux-x64", "pr-verified-reduced")
        subset = {**baseline, "steps": [
            {**step, "name": step["name"].replace("30 min)", "30 min, aot=true, r2r=false)")}
            for step in baseline["steps"]
        ]}
        rows = [observe(self.run_info, 1, [job, self.job("gate", end=end)], {}, set())
                for job, end in ((baseline, "2026-12-24T05:30:00Z"), (subset, "2026-12-24T05:24:00Z"))]
        data = aggregate(rows, BUDGETS)
        self.assertEqual({("aot", "r2r"): 1800, ("aot",): 1440},
                         {row["publish_forms"]["linux-x64"]: row["gate_wall_seconds"]["p90"]
                          for row in data["comparable_cohorts"]})


if __name__ == "__main__":
    unittest.main()
