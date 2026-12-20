import unittest
from xml.etree import ElementTree as ET

from checkpoint_p02 import WIRE_SCENARIOS, verify_wire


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
