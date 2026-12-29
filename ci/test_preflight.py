from contextlib import redirect_stderr, redirect_stdout
from io import BytesIO, StringIO
import json
from pathlib import Path
from subprocess import CompletedProcess
import unittest
from unittest.mock import patch

from preflight import ROOT, executed_tests, main, parse_args


HEAD, TREE, BASE, PREVIOUS_PUSH = (ch * 40 for ch in "abcd")


class PreflightTests(unittest.TestCase):
    def test_selects_suites_and_accepts_a_vstest_filter(self):
        suites = ("Galaxy.Base.Tests", "Galaxy.Sdk.Tests")
        self.assertIsNone(parse_args([], suites).suite)
        args = parse_args(["--suite", suites[0], "--suite", suites[1],
                           "--filter", "FullyQualifiedName~Shared"], suites)
        self.assertEqual(list(suites), args.suite)
        self.assertEqual("FullyQualifiedName~Shared", args.filter)

    def test_rejects_unknown_suites_and_invalid_filter_combinations(self):
        for argv in (["--suite", "typo"], ["--filter", "Name=Example"],
                     ["--suite", "Galaxy.Base.Tests", "--filter", " "]):
            with self.subTest(argv=argv), redirect_stderr(StringIO()), self.assertRaises(SystemExit) as error:
                parse_args(argv, ["Galaxy.Base.Tests"])
            self.assertEqual(2, error.exception.code)

    def test_rejects_missing_malformed_or_empty_evidence(self):
        path = Path("results.trx")
        with patch.object(Path, "open", side_effect=FileNotFoundError), self.assertRaisesRegex(ValueError, "missing"):
            executed_tests(path)
        for xml in (b"<TestRun", b"<TestRun/>",
                    b'<TestRun><ResultSummary><Counters executed="0"/></ResultSummary></TestRun>',
                    b'<TestRun><ResultSummary><Counters executed="2"/></ResultSummary></TestRun>'):
            with self.subTest(xml=xml), patch.object(Path, "open", return_value=BytesIO(xml)):
                with self.assertRaises(ValueError):
                    executed_tests(path)

    def test_accepts_fresh_executed_results_in_a_namespaced_trx(self):
        xml = b'''<TestRun xmlns="http://microsoft.com/schemas/VisualStudio/TeamTest/2010">
          <ResultSummary><Counters executed="1" /></ResultSummary>
          <Results><UnitTestResult outcome="Passed" /></Results>
        </TestRun>'''
        with patch.object(Path, "open", return_value=BytesIO(xml)):
            self.assertEqual(1, executed_tests(Path("results.trx")))

    def run_candidate(self, *, extra=(), statuses=("", ""), final=(HEAD, TREE),
                      base_ref="refs/remotes/origin/main", bases=(BASE, BASE)):
        statuses = iter(statuses)
        identities = iter(((HEAD, TREE), final))
        target_bases = iter(bases)
        upstream_tips = iter((PREVIOUS_PUSH, HEAD))
        commands = []

        def run(command, **kwargs):
            commands.append(command)
            if command[0] == "dotnet":
                return CompletedProcess(command, 0)
            match command[1:]:
                case ["status", "--porcelain", "--untracked-files=normal"]:
                    output = next(statuses)
                case ["rev-parse", "HEAD", "HEAD^{tree}"]:
                    output = "\n".join(next(identities))
                case ["rev-parse", "--verify", "@{upstream}"]:
                    # The topic branch tracks its own remote copy, which advances during preflight.
                    output = next(upstream_tips)
                case ["merge-base", "--", _, ref] | ["merge-base", _, ref]:
                    if ref in (PREVIOUS_PUSH, HEAD):
                        output = ref
                    else:
                        self.assertEqual(base_ref, ref)
                        output = next(target_bases)
                case _:
                    self.fail(f"Unexpected command: {command}")
            return CompletedProcess(command, int(output is None), stdout=output or "")

        sdk = json.loads((ROOT / "global.json").read_text(encoding="utf-8"))["sdk"]["version"]
        stdout, stderr = StringIO(), StringIO()
        with (patch("preflight.subprocess.run", side_effect=run),
              patch("preflight.subprocess.check_output", return_value=sdk) as sdk_check,
              patch("preflight.executed_tests", return_value=2),
              patch.object(Path, "mkdir"),
              redirect_stdout(stdout), redirect_stderr(stderr)):
            rc = main(["--suite", "Galaxy.Base.Tests", *extra])
        return rc, stdout.getvalue(), stderr.getvalue(), commands, sdk_check.called

    def test_refuses_a_dirty_worktree_before_invoking_dotnet(self):
        rc, output, error, commands, sdk_checked = self.run_candidate(
            statuses=("?? ci/__pycache__/test_preflight.cpython-314.pyc",))
        self.assertEqual(1, rc)
        self.assertIn("Worktree is dirty", error)
        self.assertIn("__pycache__", error)
        self.assertIn("PYTHONDONTWRITEBYTECODE=1", error)
        self.assertFalse(sdk_checked)
        self.assertTrue(all(command[0] == "git" for command in commands))
        self.assertNotIn("Preflight evidence:", output)

    def test_allow_dirty_marks_results_as_diagnostic(self):
        rc, output, error, _, _ = self.run_candidate(extra=("--allow-dirty",), statuses=(" M file", ""))
        self.assertEqual(0, rc, error)
        self.assertIn("worktree=dirty (diagnostic only)", output.splitlines()[-1])

    def test_invalidates_on_head_or_tree_movement_even_when_allowing_dirty(self):
        for final in (("e" * 40, TREE), (HEAD, "f" * 40)):
            with self.subTest(final=final):
                rc, output, error, _, _ = self.run_candidate(extra=("--allow-dirty",), final=final)
                self.assertEqual(1, rc)
                self.assertIn("moved during preflight", error)
                self.assertNotIn("Preflight evidence:", output)

    def test_invalidates_if_a_clean_run_becomes_dirty(self):
        rc, output, error, _, _ = self.run_candidate(statuses=("", " M file"))
        self.assertEqual(1, rc)
        self.assertIn("became dirty", error)
        self.assertNotIn("Preflight evidence:", output)

    def test_ignores_topic_branch_upstream_even_if_its_last_push_moves(self):
        rc, output, error, commands, _ = self.run_candidate()
        self.assertEqual(0, rc, error)
        self.assertIn(f'base_ref="refs/remotes/origin/main" base={BASE}', output.splitlines()[-1])
        self.assertFalse(any("@{upstream}" in command for command in commands))

    def test_prints_one_pasteable_summary_for_an_explicit_or_unavailable_target(self):
        ref = "origin/release"
        for base in (BASE, None):
            with self.subTest(base=base):
                rc, output, error, _, _ = self.run_candidate(base_ref=ref, bases=(base, base),
                                                            extra=("--base", ref, "--filter", "Name=Example"))
                self.assertEqual(0, rc, error)
                identity = f'base_ref="{ref}" base={base or "unavailable"} head={HEAD} tree={TREE}'
                self.assertEqual(f"Preflight candidate: {identity}", output.splitlines()[0])
                self.assertEqual(
                    [f"Preflight evidence: {identity} | worktree=clean | Release build, catalog, tests passed"
                     ' | suites=Galaxy.Base.Tests | filter="Name=Example"'],
                    [line for line in output.splitlines() if line.startswith("Preflight evidence:")])

    def test_invalidates_if_the_target_merge_base_moves(self):
        rc, output, error, _, _ = self.run_candidate(bases=(BASE, HEAD))
        self.assertEqual(1, rc)
        self.assertIn("Base, HEAD or tree moved", error)
        self.assertNotIn("Preflight evidence:", output)
