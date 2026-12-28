from itertools import takewhile
import json
import os
from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory
from textwrap import dedent
import unittest

from classify_changes import DEFAULT_PR_RIDS, RIDS

ROOT = Path(__file__).resolve().parents[1]
BASE_SHA = "1" * 40


def ci_step(name):
    workflow = (ROOT / ".github/workflows/ci.yml").read_text()
    step = workflow.split(f"      - name: {name}\n", 1)[1]
    body = step.split("        run: |\n", 1)[1]
    return dedent("\n".join(takewhile(lambda line: not line or line.startswith("        "), body.splitlines())))


class SchemaGatePushTests(unittest.TestCase):
    def setUp(self):
        workflow = (ROOT / ".github/workflows/schema-recheck.yml").read_text()
        detect = workflow.split("      - name: Detect schema, generator, or golden changes\n", 1)[1]
        self.script = dedent(detect.split("        run: |\n", 1)[1].split("\n      - name:", 1)[0])

        artifacts = ROOT / "artifacts"
        artifacts.mkdir(exist_ok=True)
        tmp = Path(self.enterContext(TemporaryDirectory(prefix="schema-gate-test-", dir=artifacts)))
        self.checkout = tmp / "checkout"
        self.origin = tmp / "origin"
        self.output = tmp / "output"
        for repo, schema in [(self.origin, '{"version":1}'), (self.checkout, '{"version":2}')]:
            repo.mkdir()
            self.git(repo, "init", "--quiet", "-b", "main")
            (repo / "schema").mkdir()
            (repo / "schema/protocol-version.json").write_text(schema)
            self.commit(repo)
        self.before = self.git(self.origin, "rev-parse", "HEAD")
        (self.checkout / "README.md").write_text("Only docs changed since the rewritten tip's parent.")
        (self.checkout / "ci").mkdir()
        for script in ("audit_rid_platform.py", "classify_changes.py", "checkpoint_p02.py"):
            (self.checkout / "ci" / script).write_bytes((ROOT / "ci" / script).read_bytes())
        self.commit(self.checkout)
        self.git(self.checkout, "remote", "add", "origin", self.origin.as_uri())

    def git(self, repo, *args):
        return subprocess.check_output(["git", "-C", repo, *args], text=True).strip()

    def commit(self, repo):
        self.git(repo, "add", ".")
        self.git(repo, "-c", "user.name=Schema Test", "-c", "user.email=schema@example.invalid",
                 "-c", "commit.gpgsign=false", "commit", "--quiet", "-m", "Test commit")

    def detect(self, before, checkpoint=False, event="push", pr_base="", merge_group_base=""):
        self.output.write_text("")
        env = dict(os.environ, EVENT_NAME=event, GITHUB_REF_NAME_FULL="refs/heads/main",
                   PUSH_BEFORE=before, PR_BASE_SHA=pr_base, GITHUB_OUTPUT=str(self.output),
                   MERGE_GROUP_BASE_SHA=merge_group_base, CHECKPOINT=str(checkpoint).lower())
        return subprocess.run(["bash", "-c", self.script], cwd=self.checkout, env=env,
                              capture_output=True, text=True, timeout=30)

    def test_fetches_missing_before_sha_instead_of_using_current_parent(self):
        with self.assertRaises(subprocess.CalledProcessError):
            subprocess.check_output(["git", "-C", self.checkout, "cat-file", "-e", self.before],
                                    stderr=subprocess.DEVNULL)
        result = self.detect(self.before)
        self.assertEqual(0, result.returncode, result.stderr)
        self.assertEqual(f"base_ref={self.before}\nrun=true\n", self.output.read_text())

    def test_fails_when_the_before_sha_cannot_be_fetched(self):
        missing = "1" * 40
        result = self.detect(missing)
        self.assertNotEqual(0, result.returncode)
        self.assertIn(f"Cannot load prior push commit {missing}", result.stdout)
        self.assertEqual("", self.output.read_text())

    def test_uses_parent_when_the_event_has_no_before_sha(self):
        parent = self.git(self.checkout, "rev-parse", "HEAD^")
        for before in ("", "0" * 40):
            with self.subTest(before=before):
                result = self.detect(before)
                self.assertEqual(0, result.returncode, result.stderr)
                self.assertEqual(f"base_ref={parent}\nrun=false\n", self.output.read_text())

    def test_checkpoint_compares_the_real_base_even_without_schema_changes(self):
        parent = self.git(self.checkout, "rev-parse", "HEAD^")
        for event in ("push", "pull_request"):
            with self.subTest(event=event):
                result = self.detect(parent, checkpoint=True, event=event, pr_base=parent)
                self.assertEqual(0, result.returncode, result.stderr)
                self.assertEqual(f"base_ref={parent}\nrun=true\n", self.output.read_text())

    def test_merge_group_checkpoint_uses_queue_base_instead_of_parent(self):
        baseline = self.git(self.checkout, "rev-parse", "HEAD^")
        (self.checkout / "queued.txt").write_text("another queued change")
        self.commit(self.checkout)
        result = self.detect("", checkpoint=True, event="merge_group", merge_group_base=baseline)
        self.assertEqual(0, result.returncode, result.stderr)
        self.assertEqual(f"base_ref={baseline}\nrun=true\n", self.output.read_text())

    def test_each_settings_schema_input_alone_requires_schema_checks(self):
        for path in ("src/Galaxy.Base/Configuration/SettingsMetadata.gs",
                     "src/Galaxy.Base.Strings/SettingsStrings.gs",
                     "tools/Galaxy.SettingsGen/Program.gs", "schemas/settings.schema.json"):
            baseline = self.git(self.checkout, "rev-parse", "HEAD")
            source = self.checkout / path
            source.parent.mkdir(parents=True, exist_ok=True)
            source.write_text("changed\n")
            self.commit(self.checkout)
            for event in ("push", "pull_request"):
                with self.subTest(path=path, event=event):
                    result = self.detect(baseline, event=event, pr_base=baseline)
                    self.assertEqual(0, result.returncode, result.stderr)
                    self.assertEqual(f"base_ref={baseline}\nrun=true\n", self.output.read_text())


class CheckpointSchemaEvidenceTests(unittest.TestCase):
    def require_results(self, **overrides):
        script = ci_step("Require CI results")
        env = dict(os.environ, GITHUB_EVENT_NAME="pull_request", SELECTED_RIDS="",
                   GITHUB_STEP_SUMMARY=os.devnull,
                   DOCS_ONLY="", PR_BASE_SHA=BASE_SHA, PLAN_BASE_SHA="",
                   CHANGES_RESULT="success", GRAPH_RESULT="success", BUILD_RESULT="success",
                   SCHEMA_RESULT="success", RUN_PRODUCT_MATRIX="true", OS_RESULT="success",
                   VERDICTS_RESULT="success", SPIKE_COMPILE_RESULT="success",
                   WIRE_RESULT="success", RUN_WIRE="true",
                   RELEASE_TAG="false", SCHEMA_CHECKPOINT_VERIFIED="true")
        return subprocess.run(["bash", "-e", "-c", script], env=env | overrides, timeout=30,
                              capture_output=True).returncode == 0

    def test_successful_schema_job_without_evidence_cannot_pass_full_checkpoint(self):
        for verified in ("", "false", "true"):
            with self.subTest(verified=verified):
                self.assertEqual(verified == "true", self.require_results(SCHEMA_CHECKPOINT_VERIFIED=verified))

    def test_gate_requires_each_selected_job_even_when_skipped_or_cancelled(self):
        for job in ("CHANGES_RESULT", "GRAPH_RESULT", "BUILD_RESULT", "OS_RESULT", "SCHEMA_RESULT", "WIRE_RESULT",
                    "VERDICTS_RESULT", "SPIKE_COMPILE_RESULT"):
            for result in ("failure", "cancelled", "skipped"):
                with self.subTest(job=job, result=result):
                    self.assertFalse(self.require_results(**{job: result}))

    def test_required_gate_matches_clean_build_tiers_and_rejects_reused_evidence(self):
        script = ci_step("Require each expected RID job to succeed")
        mock = """gh() { printf '%s\\n' "$JOBS"; }
        """
        for mode, allowed, linux, secondary, attempt, error in [
            ("true", "true", "linux-proof", "secondary", 2, ""),
            ("true", "true", "full", "secondary", 2, "missing clean-build tier"),
            ("true", "true", "linux-proof", "", 2, "missing clean-build tier"),
            ("true", "true", "linux-proof", "secondary", 1, "missing clean-build tier"),
            ("true", "false", "linux-proof", "secondary", 2, "Full clean-build evidence is required"),
            ("false", "false", "full", "full", 2, ""),
            ("false", "false", "full", "secondary", 2, "missing clean-build tier"),
        ]:
            with self.subTest(mode=mode, allowed=allowed, linux=linux, secondary=secondary, attempt=attempt):
                jobs = [{"name": f"Build and test {rid} / {rid} (native)", "conclusion": "success",
                         "run_attempt": attempt if rid == "win-x64" else 2,
                         "steps": [{"name": f"Clean-build tier ({tier})", "conclusion": "success"}] if tier else []}
                        for rid, tier in zip(DEFAULT_PR_RIDS, [linux, secondary, secondary])]
                env = dict(os.environ, GITHUB_EVENT_NAME="pull_request", GITHUB_REPOSITORY="example/repo",
                           GITHUB_RUN_ID="123", GITHUB_RUN_ATTEMPT="2", GITHUB_STEP_SUMMARY=os.devnull,
                           GITHUB_OUTPUT=os.devnull, SELECTED_RIDS=json.dumps(DEFAULT_PR_RIDS),
                           PRODUCT_RIDS=json.dumps(RIDS), CLEAN_BUILD_LINUX_ONCE=mode,
                           ALLOW_CLEAN_BUILD_DEFERRAL=allowed, PLAN_REASON="pr-verified-reduced",
                           RUN_PUBLISH="false",
                           JOBS="\n".join(map(json.dumps, jobs)))
                result = subprocess.run(["bash", "-eo", "pipefail", "-c", mock + script],
                                        env=env, capture_output=True, text=True, timeout=30)
                output = result.stdout + result.stderr
                self.assertEqual(not error, result.returncode == 0, output)
                if error:
                    self.assertIn(error, output)

    def test_gate_allows_classified_docs_only_skips_but_requires_verdicts(self):
        docs = dict(SELECTED_RIDS="[]", RUN_PRODUCT_MATRIX="false", BUILD_RESULT="skipped", OS_RESULT="skipped",
                    PLAN_BASE_SHA=BASE_SHA, DOCS_ONLY="true", SCHEMA_RESULT="skipped",
                    RUN_WIRE="false", WIRE_RESULT="skipped", SPIKE_COMPILE_RESULT="skipped")
        self.assertTrue(self.require_results(**docs))
        self.assertFalse(self.require_results(**docs, VERDICTS_RESULT="failure"))
        self.assertFalse(self.require_results(**(docs | {"SPIKE_COMPILE_RESULT": "success"})))
        for invalid in ({"SELECTED_RIDS": ""}, {"PLAN_BASE_SHA": ""}, {"PLAN_BASE_SHA": "2" * 40},
                        {"DOCS_ONLY": "false"}):
            self.assertFalse(self.require_results(**(docs | invalid)))
        self.assertFalse(self.require_results(**docs, GITHUB_EVENT_NAME="merge_group"))

    def test_release_tag_skips_spike_compilation_but_requires_schema(self):
        release = dict(GITHUB_EVENT_NAME="push", RELEASE_TAG="true", BUILD_RESULT="skipped",
                       SPIKE_COMPILE_RESULT="skipped", OS_RESULT="skipped",
                       VERDICTS_RESULT="skipped", GRAPH_RESULT="skipped", RUN_WIRE="false", WIRE_RESULT="skipped")
        self.assertTrue(self.require_results(**release))
        self.assertFalse(self.require_results(**(release | {"SPIKE_COMPILE_RESULT": "success"})))
        self.assertFalse(self.require_results(**release, SCHEMA_RESULT="skipped"))

    def test_merge_group_requires_wire_independently_of_the_path_plan(self):
        workflow = (ROOT / ".github/workflows/ci.yml").read_text()
        wire = workflow.split("\n  wire:\n", 1)[1].split("\n  schema-gates:\n", 1)[0]
        self.assertIn("if: ${{ github.event_name == 'merge_group' || needs.changes.outputs.run_wire == 'true' }}", wire)
        self.assertTrue(self.require_results(GITHUB_EVENT_NAME="merge_group"))
        self.assertFalse(self.require_results(GITHUB_EVENT_NAME="merge_group", RUN_WIRE="false", WIRE_RESULT="skipped"))
        self.assertFalse(self.require_results(GITHUB_EVENT_NAME="merge_group", RUN_WIRE="true", WIRE_RESULT="skipped"))


class OsCoverageInvocationTests(unittest.TestCase):
    def test_reuse_and_source_fallback_preserve_arguments_and_status(self):
        artifacts = ROOT / "artifacts"
        artifacts.mkdir(exist_ok=True)
        with TemporaryDirectory(prefix="os-coverage-tool-", dir=artifacts) as directory:
            tool = Path(directory) / "galaxy-oscoverage"
            tool.with_suffix(".dll").touch()
            tool.with_suffix(".runtimeconfig.json").touch()
            deps = tool.with_suffix(".deps.json")
            args = ["--trx-dir", "trx-results", "--defer-os", "macos"]
            source = ["run", "--project", "tools/Galaxy.OsCoverage/Galaxy.OsCoverage.gsproj", "-c", "Release", "--"]
            script = 'dotnet() { printf "%s\\n" "$@"; return "$VERIFIER_STATUS"; }\n'
            script += ci_step("Verify OS-gated tests for the selected families")
            for reused, complete, status, invocation in [
                (True, True, "0", [str(tool.with_suffix(".dll"))]),
                (True, True, "1", [str(tool.with_suffix(".dll"))]),
                (True, False, "0", source),
                (False, True, "0", source),
            ]:
                with self.subTest(reused=reused, complete=complete, status=status):
                    if complete:
                        deps.touch()
                    else:
                        deps.unlink(missing_ok=True)
                    env = dict(os.environ, REUSED_VERIFIER=str(tool) if reused else "",
                               SELECTED_RIDS='["linux-x64","win-x64"]', VERIFIER_STATUS=status)
                    result = subprocess.run(["bash", "-eo", "pipefail", "-c", script],
                                            env=env, capture_output=True, text=True, timeout=30)
                    self.assertEqual(int(status), result.returncode, result.stderr)
                    self.assertEqual(invocation + args, result.stdout.splitlines())


class SpikeCompileTests(unittest.TestCase):
    def test_spike_compile_uses_product_selection_and_runs_independently(self):
        workflow = (ROOT / ".github/workflows/ci.yml").read_text()
        target = (ROOT / ".github/workflows/ci-target.yml").read_text()
        product = workflow.split("\n  build-and-test:\n", 1)[1].split("\n  os-coverage:", 1)[0]
        spike = workflow.split("\n  spike-compile:\n", 1)[1].split("\n  wire:", 1)[0]
        product_condition = next(line for line in product.splitlines() if line.startswith("    if: "))
        self.assertIn(product_condition, spike.splitlines())
        self.assertIn("    needs: changes", spike.splitlines())
        self.assertIn("run: bash ci/build-spikes.sh", spike)
        self.assertNotIn("ci/build-spikes.sh", target)

    def test_publish_gate_requires_a_successful_smoke_in_this_attempt(self):
        script = ci_step("Require each expected RID job to succeed")
        gh_mock = """gh() {
            [[ "$3" == repos/example/repo/actions/runs/123/attempts/2/jobs\\?per_page=100 ]] || return 1
            printf '%s\\n' "$JOBS"
        }
        """
        native = {"name": "Build and test linux-x64 / linux-x64 (native)", "conclusion": "success",
                  "run_attempt": 2, "steps": [{"name": "Clean-build tier (full)", "conclusion": "success"}]}
        smoke_name = "Verify hook-enabled Linux NativeAOT supervisor startup"
        smoke = {"name": smoke_name, "conclusion": "success"}
        for publish, attempt, steps, expected in [
            ("true", 2, [smoke], True),
            ("true", 2, [], False),
            ("true", 2, [smoke | {"conclusion": "skipped"}], False),
            ("true", 1, [smoke], False),
            ("false", 1, [], True),
        ]:
            with self.subTest(publish=publish, attempt=attempt, steps=steps):
                spike = {"name": "Full product CI / Spike compile", "conclusion": "success",
                         "run_attempt": attempt, "steps": steps}
                env = dict(os.environ, GITHUB_EVENT_NAME="pull_request", GITHUB_REPOSITORY="example/repo",
                           GITHUB_RUN_ID="123", GITHUB_RUN_ATTEMPT="2", GITHUB_STEP_SUMMARY=os.devnull,
                           GITHUB_OUTPUT=os.devnull, SELECTED_RIDS='["linux-x64"]', RUN_PUBLISH=publish,
                           PRODUCT_RIDS='["linux-x64"]', CLEAN_BUILD_LINUX_ONCE="false",
                           JOBS="\n".join(map(json.dumps, [native, spike])))
                result = subprocess.run(["bash", "-eo", "pipefail", "-c", gh_mock + script],
                                        env=env, capture_output=True, text=True, timeout=30)
                self.assertEqual(expected, result.returncode == 0, result.stderr)
                if not expected:
                    self.assertIn("Expected the hook-enabled NativeAOT smoke to succeed in this attempt",
                                  result.stderr)

    @unittest.skipUnless(os.environ.get("GALAXY_TEST_SPIKE_COMPILE") == "1",
                         "requires .NET; opt in without adding a build to docs-only CI")
    def test_broken_spike_source_fails_compile_check(self):
        artifacts = ROOT / "artifacts"
        artifacts.mkdir(exist_ok=True)
        with TemporaryDirectory(prefix="spike-compile-test-", dir=artifacts) as directory:
            checkout = Path(directory)
            (checkout / "global.json").write_bytes((ROOT / "global.json").read_bytes())
            project = checkout / "spikes" / "Broken"
            project.mkdir(parents=True)
            (project / "Broken.gsproj").write_text(dedent("""\
                <Project Sdk="Gsharp.NET.Sdk">
                  <PropertyGroup>
                    <TargetFramework>net11.0</TargetFramework>
                    <OutputType>Exe</OutputType>
                  </PropertyGroup>
                </Project>
                """))
            source = project / "Program.gs"
            env = dict(os.environ, MSBUILDDISABLENODEREUSE="1", NuGetAudit="false")
            for body, success in (("return 0", True), ("return MissingSpikeSymbol", False)):
                source.write_text(f"package Broken\nfunc Main() int32 {{ {body} }}\n")
                result = subprocess.run(["bash", ROOT / "ci/build-spikes.sh"], cwd=checkout,
                                        env=env, capture_output=True, text=True, timeout=180)
                log = result.stdout + result.stderr
                self.assertEqual(success, result.returncode == 0, log)
                if not success:
                    self.assertRegex(log, r"(?m)error .*MissingSpikeSymbol")


class RidJobGateTests(unittest.TestCase):
    def step(self, name, **overrides):
        with TemporaryDirectory() as directory:
            output = Path(directory) / "output"
            summary = Path(directory) / "summary"
            env = dict(os.environ, GITHUB_OUTPUT=str(output), GITHUB_STEP_SUMMARY=str(summary),
                       GITHUB_EVENT_NAME="pull_request", GITHUB_REPOSITORY="example/product",
                       GITHUB_RUN_ID="42", GITHUB_RUN_ATTEMPT="3", PRODUCT_RIDS=json.dumps(RIDS),
                       RUN_PUBLISH="false", CLEAN_BUILD_LINUX_ONCE="false")
            stubs = """
            gh() {
                [[ "$1" == api && "$2" == --paginate &&
                   "$3" == 'repos/example/product/actions/runs/42/attempts/3/jobs?per_page=100' ]] || return 65
                jq -c '{jobs: .}' <<< "$JOB_FIXTURE" | jq -c "$5"
            }
            """
            result = subprocess.run(["bash", "-eo", "pipefail", "-c", dedent(stubs) + ci_step(name)],
                                    env=env | overrides, capture_output=True, text=True, timeout=30)
            return result, output.read_text() if output.exists() else ""

    def test_accepts_only_an_explicit_docs_plan_from_the_current_base(self):
        base_plan = dict(PLAN_OUTCOME="success", BASE_SHA=BASE_SHA, PLAN_BASE_SHA=BASE_SHA,
                         RID_PLAN="[]", DOCS_ONLY="true", RUN_WIRE="false", RUN_PUBLISH="false")
        result, output = self.step("Accept base RID plan", **base_plan)
        self.assertEqual(0, result.returncode, result.stderr)
        self.assertIn("docs_only=true\n", output)
        for invalid in ({"PLAN_BASE_SHA": ""}, {"PLAN_BASE_SHA": "2" * 40}, {"PLAN_OUTCOME": "failure"},
                        {"RID_PLAN": ""}, {"DOCS_ONLY": "false"}, {"RID_PLAN": '["linux-x64"]'}):
            with self.subTest(invalid=invalid):
                result, output = self.step("Accept base RID plan", **(base_plan | invalid))
                self.assertEqual(0, result.returncode, result.stderr)
                self.assertEqual("", output)

    def test_requires_one_successful_conclusion_per_selected_rid_in_this_attempt(self):
        def verify(jobs, event="pull_request"):
            return self.step("Require each expected RID job to succeed",
                             SELECTED_RIDS=json.dumps(DEFAULT_PR_RIDS),
                             JOB_FIXTURE=json.dumps(jobs), GITHUB_EVENT_NAME=event)

        def job(rid, status="success", prefix=""):
            return {"name": f"{prefix}Build and test {rid} / {rid} (native)", "conclusion": status,
                    "run_attempt": 3, "steps": [
                        {"name": "CI cohort (full-requested, 45 min, aot=false, r2r=false) and advisory cutoffs"},
                        {"name": "Clean-build tier (full)", "conclusion": "success"},
                    ]}

        selected = [job(rid) for rid in DEFAULT_PR_RIDS]
        result, output = verify(selected + [job("osx-arm64", "skipped")])
        self.assertEqual(0, result.returncode, result.stderr)
        self.assertEqual(list(DEFAULT_PR_RIDS), json.loads(output.split("=", 1)[1]))
        for jobs in (selected[1:], selected + selected[:1],
                     selected[1:] + [job("linux-x64", "skipped")],
                     selected[1:] + [job("linux-x64", "failure")],
                     selected[1:] + [job("linux-x64", None)]):
            result, output = verify(jobs)
            self.assertNotEqual(0, result.returncode)
            self.assertIn("linux-x64:", result.stderr)
            self.assertEqual("", output)
        self.assertNotEqual(0, verify(selected, event="merge_group")[0].returncode)
        result, output = verify([job(rid, prefix="CI / ") for rid in RIDS], event="workflow_dispatch")
        self.assertEqual(0, result.returncode, result.stderr)
        self.assertEqual(list(RIDS), json.loads(output.split("=", 1)[1]))

    def test_gate_requires_macos_publish_forms_for_the_event(self):
        rids = (*DEFAULT_PR_RIDS, "osx-arm64")
        for event, plan, aot, r2r, accepted in (
            ("pull_request", "pr-verified-reduced", "true", "false", True),
            ("pull_request", "pr-verified-full", "true", "false", True),
            ("pull_request", "pr-fallback", "true", "true", False),
            ("pull_request", "pr-verified-full", "false", "false", False),
            ("push", "push", "true", "true", True),
            ("schedule", "full-requested", "true", "false", False),
            ("workflow_dispatch", "workflow_dispatch", "true", "true", True),
            ("merge_group", "merge_group", "true", "true", True),
        ):
            with self.subTest(event=event, plan=plan, aot=aot, r2r=r2r):
                jobs = [{"name": f"Build and test {rid} / {rid} (native)", "conclusion": "success",
                         "run_attempt": 3, "steps": [
                             {"name": f"CI cohort ({plan}, 45 min, aot={aot}, r2r={r2r}) and advisory cutoffs"},
                             {"name": "Clean-build tier (full)", "conclusion": "success"},
                         ]} for rid in rids]
                jobs.append({"name": "Spike compile", "run_attempt": 3, "steps": [
                    {"name": "Verify hook-enabled Linux NativeAOT supervisor startup", "conclusion": "success"},
                ]})
                result, output = self.step("Require each expected RID job to succeed",
                                           SELECTED_RIDS=json.dumps(rids), PRODUCT_RIDS=json.dumps(rids),
                                           JOB_FIXTURE=json.dumps(jobs), GITHUB_EVENT_NAME=event, RUN_PUBLISH="true")
                self.assertEqual(accepted, result.returncode == 0, result.stderr)
                if not accepted:
                    self.assertIn("osx-arm64: expected publish selection", result.stderr)
                    self.assertEqual("", output)


class SchemaWaiverTests(unittest.TestCase):
    def run_compat(self, labels, api_available=True):
        workflow = (ROOT / ".github/workflows/schema-recheck.yml").read_text()
        gate = workflow.split("      - name: Schema compatibility gate\n", 1)[1]
        script = dedent(gate.split("        run: |\n", 1)[1].split("\n      - name:", 1)[0])
        stubs = """
        gh() {
            [ "$API_AVAILABLE" = true ] || return 75
            [ "$1 $2 $3" = "api repos/example/galaxy/pulls/42 --jq" ] || return 65
            jq -c "$4" <<< "$LIVE_PR"
        }
        dotnet() { printf '%s\\n' "$@"; }
        """
        env = dict(os.environ, GITHUB_EVENT_NAME="pull_request", GITHUB_REPOSITORY="example/galaxy",
                   PR_NUMBER="42", COMPAT_BASE_REF="base",
                   LIVE_PR=json.dumps({"labels": [{"name": label} for label in labels]}),
                   API_AVAILABLE=str(api_available).lower())
        env.pop("GITHUB_EVENT_PATH", None)
        return subprocess.run(["bash", "-e", "-c", dedent(stubs) + script], env=env,
                              capture_output=True, text=True, timeout=30)

    def test_only_live_exact_label_grants_waiver(self):
        for labels, waived in ((["schema-break-ok"], True), ([], False), (["schema-break-ok-later"], False)):
            with self.subTest(labels=labels):
                result = self.run_compat(labels)
                self.assertEqual(0, result.returncode, result.stderr)
                self.assertEqual(waived, "--waive-experimental" in result.stdout.splitlines())

    def test_label_lookup_failure_stops_compatibility_gate(self):
        result = self.run_compat([], api_available=False)
        self.assertNotEqual(0, result.returncode)
        self.assertEqual("", result.stdout)
