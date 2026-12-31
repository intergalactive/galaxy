from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest
from xml.etree import ElementTree as ET

from checkpoint_p02 import A0_CASES, CASES, P03A_CASES, P03_SDK_TOOL_CASES, RIDS, SESSION_LIFECYCLE_SCENARIOS, TRX, WIRE_SCENARIOS, collect, verify_wire


ROOT = Path(__file__).resolve().parents[1]
CHECKPOINT_FACTS = (*A0_CASES.items(), *P03A_CASES.items(), *P03_SDK_TOOL_CASES.items())


class CheckpointGateTests(unittest.TestCase):
    def setUp(self):
        artifacts = ROOT / "artifacts"
        artifacts.mkdir(exist_ok=True)
        self.reports = Path(self.enterContext(TemporaryDirectory(prefix="checkpoint-p02-test-", dir=artifacts)))
        wire = ET.Element("testsuites", name="conformance.dotnet")
        suite = ET.SubElement(wire, "testsuite", name="conformance.dotnet")
        for scenario in sorted(WIRE_SCENARIOS | SESSION_LIFECYCLE_SCENARIOS):
            ET.SubElement(suite, "testcase", classname="dotnet", name=f"{scenario}: Example")

        for rid in RIDS:
            evidence = self.reports / f"checkpoint-p02-{rid}"
            evidence.mkdir()
            checkpoint = ET.Element("testsuite", name="checkpoint-p02", hostname=rid,
                                    failures="0", errors="0", skipped="0")
            for project, cases in CASES.items():
                for cls, method in sorted(cases):
                    ET.SubElement(checkpoint, "testcase", classname=f"{project}.{cls}", name=method)
            checkpoint.set("tests", str(len(checkpoint)))
            ET.ElementTree(checkpoint).write(evidence / "checkpoint.xml")
            ET.ElementTree(wire).write(evidence / "wire.xml")
        self.rid = RIDS[-1]
        self.checkpoint = self.reports / f"checkpoint-p02-{self.rid}" / "checkpoint.xml"

    def verify(self):
        return subprocess.run(
            [sys.executable, ROOT / "ci/checkpoint_p02.py", "verify", self.reports],
            capture_output=True, text=True, timeout=15,
        )

    def test_accepts_complete_evidence_for_all_product_rids(self):
        result = self.verify()
        self.assertEqual(0, result.returncode, result.stderr)
        self.assertEqual(list(RIDS), [line.split(":", 1)[0] for line in result.stdout.splitlines()])

    def test_rejects_missing_rid(self):
        self.checkpoint.parent.rename(self.reports / "unused")
        result = self.verify()
        self.assertEqual(1, result.returncode, result.stdout)
        self.assertIn(f"checkpoint-p02-{self.rid}", result.stderr)

    def test_requires_session_lifecycle_evidence_on_every_rid(self):
        path = self.checkpoint.with_name("wire.xml")
        report = ET.parse(path)
        suite = report.find("testsuite")
        suite.remove(next(case for case in suite if case.get("name").startswith("sessions-003: ")))
        report.write(path)
        result = self.verify()
        self.assertEqual(1, result.returncode, result.stdout)
        self.assertIn(f"{self.rid}: missing p03-session-lifecycle wire scenarios: sessions-003", result.stderr)

    def test_requires_each_a0_p03a_and_sdk_tool_fact_on_the_selected_rid(self):
        original = self.checkpoint.read_bytes()
        for project, cases in CHECKPOINT_FACTS:
            for cls, method in sorted(cases):
                with self.subTest(method=method):
                    suite = ET.fromstring(original)
                    case = suite.find(f"testcase[@classname='{project}.{cls}'][@name='{method}']")
                    suite.remove(case)
                    ET.ElementTree(suite).write(self.checkpoint)
                    result = self.verify()
                    self.assertEqual(1, result.returncode, result.stdout)
                    self.assertIn(f"{self.rid}: incomplete or failing checkpoint-p02 evidence", result.stderr)

    def test_collector_requires_one_pass_per_a0_p03a_and_sdk_tool_fact(self):
        namespace = f"{{{TRX['t']}}}"
        scenarios = ("undiscovered", "missing result", "NotExecuted", "Failed", "duplicate")
        for project, cases in CHECKPOINT_FACTS:
            target = sorted(cases)[0]
            for fault in (None, *scenarios):
                with self.subTest(project=project, fault=fault):
                    for assembly, facts in CASES.items():
                        run = ET.Element(namespace + "TestRun")
                        definitions = ET.SubElement(run, namespace + "TestDefinitions")
                        results = ET.SubElement(run, namespace + "Results")
                        for index, (cls, method) in enumerate(sorted(facts)):
                            change = fault if assembly == project and (cls, method) == target else None
                            if change == "undiscovered":
                                continue
                            test_id = str(index)
                            unit = ET.SubElement(definitions, namespace + "UnitTest", id=test_id)
                            ET.SubElement(unit, namespace + "TestMethod", className=f"{assembly}.{cls}", name=method)
                            if change != "missing result":
                                ET.SubElement(results, namespace + "UnitTestResult", testId=test_id,
                                              outcome=change if change in {"NotExecuted", "Failed"} else "Passed")
                            if change == "duplicate":
                                ET.SubElement(results, namespace + "UnitTestResult", testId=test_id, outcome="Passed")
                        ET.ElementTree(run).write(self.reports / f"{assembly}-results-{self.rid}.trx")
                    if fault:
                        with self.assertRaisesRegex(ValueError, f"expected one .*{target[1]}"):
                            collect(self.reports, self.rid, self.checkpoint)
                    else:
                        collect(self.reports, self.rid, self.checkpoint)
                        self.assertEqual(0, self.verify().returncode)

    def test_rejects_invalid_checkpoint_evidence(self):
        original = self.checkpoint.read_bytes()
        mutations = {
            "wrong hostname": lambda suite: suite.set("hostname", RIDS[0]),
            "missing named case": lambda suite: suite[0].set("name", "UnrelatedTest"),
            "duplicate named case": lambda suite: suite[0].attrib.update(suite[1].attrib),
            "failing case": lambda suite: ET.SubElement(suite[0], "failure"),
        }
        for name, mutate in mutations.items():
            with self.subTest(name=name):
                suite = ET.fromstring(original)
                mutate(suite)
                ET.ElementTree(suite).write(self.checkpoint)
                result = self.verify()
                self.assertEqual(1, result.returncode, result.stdout)
                self.assertIn(f"{self.rid}: incomplete or failing checkpoint-p02 evidence", result.stderr)


class WireEvidenceTests(unittest.TestCase):
    def setUp(self):
        self.report = ET.Element("testsuites", name="conformance.dotnet")
        self.suite = ET.SubElement(self.report, "testsuite", name="conformance.dotnet")
        self.cases = {scenario: self.add_case(scenario) for scenario in sorted(WIRE_SCENARIOS)}

    def add_case(self, scenario):
        return ET.SubElement(self.suite, "testcase", classname="dotnet", name=f"{scenario}: Example")

    def test_accepts_additional_cases(self):
        self.add_case("other-001")
        verify_wire(self.report, "linux-x64")

    def test_rejects_missing_case_even_if_another_case_replaces_it(self):
        self.suite.remove(self.cases["launch-004"])
        self.add_case("other-001")
        with self.assertRaisesRegex(ValueError, "missing P02 wire scenarios: launch-004"):
            verify_wire(self.report, "linux-x64")

    def test_rejects_nonpassing_or_duplicate_required_cases(self):
        case = self.cases["launch-004"]
        for outcome in ("failure", "error", "skipped"):
            with self.subTest(outcome=outcome):
                detail = ET.SubElement(case, outcome)
                with self.assertRaisesRegex(ValueError, "one passing .NET wire result for launch-004"):
                    verify_wire(self.report, "linux-x64")
                case.remove(detail)
        self.add_case("launch-004")
        with self.assertRaisesRegex(ValueError, "one passing .NET wire result for launch-004"):
            verify_wire(self.report, "linux-x64")
