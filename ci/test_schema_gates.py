import os
from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory
from textwrap import dedent
import unittest


ROOT = Path(__file__).resolve().parents[1]


class SchemaGatePushTests(unittest.TestCase):
    def setUp(self):
        workflow = (ROOT / ".github/workflows/ci.yml").read_text()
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
        self.commit(self.checkout)
        self.git(self.checkout, "remote", "add", "origin", self.origin.as_uri())

    def git(self, repo, *args):
        return subprocess.check_output(["git", "-C", repo, *args], text=True).strip()

    def commit(self, repo):
        self.git(repo, "add", ".")
        self.git(repo, "-c", "user.name=Schema Test", "-c", "user.email=schema@example.invalid",
                 "-c", "commit.gpgsign=false", "commit", "--quiet", "-m", "Test commit")

    def detect(self, before):
        self.output.write_text("")
        env = dict(os.environ, EVENT_NAME="push", GITHUB_REF_NAME_FULL="refs/heads/main",
                   PUSH_BEFORE=before, GITHUB_OUTPUT=str(self.output))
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
