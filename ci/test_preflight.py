from contextlib import redirect_stderr
from io import BytesIO, StringIO
from pathlib import Path
import unittest
from unittest.mock import patch

from preflight import executed_tests, parse_args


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
