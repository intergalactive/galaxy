"""Extract and verify P02 JUnit evidence from the existing product test runs."""

import argparse
from pathlib import Path
from xml.etree import ElementTree as ET


CASES = {
    "Galaxy.Base.Tests": {
        ("WrapperArgumentTests", "ArgumentFailuresUseExactCatalogText"),
    },
    "Galaxy.Conformance.Tests": {
        ("WireTierIntegrationTests", "CheckedInWireScenariosRunAgainstDotnetDriver"),
    },
    "Galaxy.Sdk.Tests": {
        ("SdkLifecycleTests", "BuiltRuntimeConnectsAndSurvivesUnknownRawCall"),
        ("SdkTcpTests", "BuiltRuntimeAuthenticatesWithGeneratedTokenAndExits"),
    },
}
RIDS = (
    "linux-x64", "linux-arm64", "linux-musl-x64", "linux-musl-arm64",
    "osx-x64", "osx-arm64", "win-x64", "win-arm64",
)
TRX = {"t": "http://microsoft.com/schemas/VisualStudio/TeamTest/2010"}


def collect(directory, rid, destination):
    suite = ET.Element("testsuite", name="checkpoint-p02", hostname=rid)
    for project, cases in CASES.items():
        root = ET.parse(directory / f"{project}-results-{rid}.trx").getroot()
        for cls, method in sorted(cases):
            name = f"{project}.{cls}"
            definitions = [
                test for test in root.findall("t:TestDefinitions/t:UnitTest", TRX)
                if (definition := test.find("t:TestMethod", TRX)) is not None
                and definition.get("className") == name and definition.get("name") == method
            ]
            if len(definitions) != 1:
                raise ValueError(f"{rid}: expected one test definition for {name}.{method}")
            results = [
                test for test in root.findall("t:Results/t:UnitTestResult", TRX)
                if test.get("testId") == definitions[0].get("id")
            ]
            if len(results) != 1 or results[0].get("outcome") != "Passed":
                raise ValueError(f"{rid}: expected one passing result for {name}.{method}")
            ET.SubElement(suite, "testcase", classname=name, name=method)
    suite.attrib.update(tests=str(len(suite)), failures="0", errors="0", skipped="0")
    destination.parent.mkdir(parents=True, exist_ok=True)
    ET.ElementTree(suite).write(destination, encoding="utf-8", xml_declaration=True)


def verify(directory, rids):
    expected = {(f"{project}.{cls}", method) for project, cases in CASES.items()
                for cls, method in cases}
    for rid in rids:
        suite = ET.parse(directory / f"checkpoint-p02-{rid}" / "checkpoint.xml").getroot()
        cases = suite.findall("testcase")
        observed = {(case.get("classname"), case.get("name")) for case in cases}
        if (suite.tag != "testsuite" or suite.get("name") != "checkpoint-p02"
                or suite.get("hostname") != rid or suite.get("tests") != str(len(expected))
                or any(suite.get(key) != "0" for key in ("failures", "errors", "skipped"))
                or len(cases) != len(expected) or observed != expected
                or any(suite.findall(f".//{tag}") for tag in ("failure", "error", "skipped"))):
            raise ValueError(f"{rid}: incomplete or failing checkpoint-p02 evidence")
        print(f"{rid}: {len(cases)} checkpoint-p02 tests passed")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    collection = commands.add_parser("collect")
    collection.add_argument("directory", type=Path)
    collection.add_argument("rid", choices=RIDS)
    collection.add_argument("destination", type=Path)
    verification = commands.add_parser("verify")
    verification.add_argument("directory", type=Path)
    verification.add_argument("rids", nargs="*", choices=RIDS, metavar="RID")
    args = parser.parse_args()
    try:
        if args.command == "collect":
            collect(args.directory, args.rid, args.destination)
        else:
            verify(args.directory, args.rids or RIDS)
    except (OSError, ValueError, ET.ParseError) as error:
        parser.exit(1, f"checkpoint-p02: {error}\n")


if __name__ == "__main__":
    main()
