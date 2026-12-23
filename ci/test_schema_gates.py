import json
import os
from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory
from textwrap import dedent
import unittest


ROOT = Path(__file__).resolve().parents[1]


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
        for script in ("classify_changes.py", "checkpoint_p02.py"):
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
        workflow = (ROOT / ".github/workflows/ci.yml").read_text()
        gate = workflow.split("      - name: Require CI results\n", 1)[1]
        script = dedent(gate.split("        run: |\n", 1)[1].split("\n      - name:", 1)[0])
        env = dict(os.environ, GITHUB_EVENT_NAME="pull_request", SELECTED_RIDS="",
                   CHANGES_RESULT="success", BUILD_RESULT="success",
                   SCHEMA_RESULT="success", RUN_PRODUCT_MATRIX="true", OS_RESULT="success",
                   VERDICTS_RESULT="success", WIRE_RESULT="success", RUN_WIRE="true",
                   RELEASE_TAG="false", SCHEMA_CHECKPOINT_VERIFIED="true")
        return subprocess.run(["bash", "-e", "-c", script], env=env | overrides, timeout=30,
                              capture_output=True).returncode == 0

    def test_successful_schema_job_without_evidence_cannot_pass_full_checkpoint(self):
        for verified in ("", "false", "true"):
            with self.subTest(verified=verified):
                self.assertEqual(verified == "true", self.require_results(SCHEMA_CHECKPOINT_VERIFIED=verified))

    def test_gate_requires_each_selected_job_even_when_skipped_or_cancelled(self):
        for job in ("CHANGES_RESULT", "BUILD_RESULT", "OS_RESULT", "SCHEMA_RESULT", "WIRE_RESULT", "VERDICTS_RESULT"):
            for result in ("failure", "cancelled", "skipped"):
                with self.subTest(job=job, result=result):
                    self.assertFalse(self.require_results(**{job: result}))

    def test_gate_allows_classified_docs_only_skips_but_requires_verdicts(self):
        docs = dict(SELECTED_RIDS="[]", RUN_PRODUCT_MATRIX="false", BUILD_RESULT="skipped", OS_RESULT="skipped",
                    SCHEMA_RESULT="skipped", RUN_WIRE="false", WIRE_RESULT="skipped")
        self.assertTrue(self.require_results(**docs))
        self.assertFalse(self.require_results(**docs, VERDICTS_RESULT="failure"))
        self.assertFalse(self.require_results(**(docs | {"SELECTED_RIDS": ""})))
        self.assertFalse(self.require_results(**docs, GITHUB_EVENT_NAME="merge_group"))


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
