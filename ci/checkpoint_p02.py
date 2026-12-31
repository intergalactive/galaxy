"""Extract and verify checkpoint evidence from the existing product test runs."""

import argparse
from pathlib import Path
from xml.etree import ElementTree as ET


A0_CASES = {
    "Galaxy.Base.Tests": {
        ("Protocol.SendRpcTests", "StreamedSendMatchesCanonicalAndRequestGoldens"),
        ("Protocol.SendRpcTests", "A0OfflineLoopbackSseMatchesReplaySequence"),
        ("Protocol.SendRpcTests", "A0ChangedSystemPromptShapeMissesReplay"),
    },
    "Galaxy.Conformance.Tests": {
        ("RuntimeTierIntegrationTests", "A0RunsThroughTheDotnetDriverAndRealRuntime"),
        ("RuntimeTierIntegrationTests", "A0FailsTheScenarioWhenTheRequestChanges"),
    },
}
# The P03a exit: the shutdown scenario through the real runtime, the canonical golden ending with
# session.shutdown, session.log and session.shutdown, the response-first test (P03.17), the
# projection determinism test (P03.10) and the tag-index lint.
P03A_CASES = {
    "Galaxy.Base.Tests": {
        ("Protocol.SendRpcTests", "P03aCanonicalSequenceEndsWithSessionShutdown"),
        ("Protocol.SendRpcTests", "SessionLogReturnsTheEventIdOfItsLevelEventAndHonorsEphemeral"),
        ("Protocol.SendRpcTests", "SessionShutdownReturnsNullAfterDeliveringShutdownThenRemovesRouting"),
        ("Protocol.ConversationProjectionTests", "RecordedLogReplaysLiveChatByteForByte"),
    },
    "Galaxy.Conformance.Tests": {
        ("RuntimeTierIntegrationTests", "P03aRunsTheShutdownSequenceThroughTheDotnetDriverAndRealRuntime"),
    },
    "Galaxy.Architecture.Tests": {
        ("RequestPipelineTests", "ScriptedCreatesAlwaysReplyBeforeAnnouncingTheirSession"),
        ("TagIndexLintTests", "EveryCatalogTagAndMarkerHasAnIndexRow"),
        ("TagIndexLintTests", "ModelVisibleCodeBuildsTagsOnlyFromTheCatalog"),
        ("TagIndexLintTests", "DirectReplayRemovalsAgreeAcrossCatalogIndexAndReplayTable"),
        ("TagIndexLintTests", "ReplayStripsEachDirectMarkerFromAUserMessage"),
        ("TagIndexLintTests", "NestedBlocksLeaveOnlyWithTheirSystemReminder"),
        ("TagIndexLintTests", "LintRejectsAnUndeclaredTag"),
        ("TagIndexLintTests", "LintRejectsTagLiteralsOutsideTheCatalog"),
        ("TagIndexLintTests", "LintRejectsANestedBlockMarkedForDirectRemoval"),
        ("TagIndexLintTests", "CatalogConstsAreExactlyTheTagsAndMarkers"),
        ("TagIndexLintTests", "LintRejectsATagBuiltFromAnythingButACatalogConst"),
        ("TagIndexLintTests", "LintRejectsACatalogConstOutsideTagsAndMarkers"),
        ("TagIndexLintTests", "LintRejectsAnIndexRowMarkedBothDirectAndNested"),
    },
}
# The p03-sdk-tool checkpoint: one offline turn in which an SDK custom tool runs through sendAndWait,
# in process against both request goldens and through the .NET driver and the real runtime.
P03_SDK_TOOL_CASES = {
    "Galaxy.Base.Tests": {
        ("Protocol.SendRpcTests", "SdkToolTurnMatchesBothRequestGoldensOffline"),
    },
    "Galaxy.Conformance.Tests": {
        ("RuntimeTierIntegrationTests", "SdkToolRunsThroughTheDotnetDriverAndRealRuntime"),
        ("RuntimeTierIntegrationTests", "SdkToolFailsTheScenarioWhenTheToolResultChanges"),
    },
}
CASES = {
    "Galaxy.Base.Tests": {
        ("WrapperArgumentTests", "ArgumentFailuresUseExactCatalogText"),
    } | A0_CASES["Galaxy.Base.Tests"] | P03A_CASES["Galaxy.Base.Tests"] |
        P03_SDK_TOOL_CASES["Galaxy.Base.Tests"],
    "Galaxy.Conformance.Tests": {
        ("WireTierIntegrationTests", "CheckedInWireScenariosRunAgainstDotnetDriver"),
    } | A0_CASES["Galaxy.Conformance.Tests"] | P03A_CASES["Galaxy.Conformance.Tests"] |
        P03_SDK_TOOL_CASES["Galaxy.Conformance.Tests"],
    "Galaxy.Architecture.Tests": P03A_CASES["Galaxy.Architecture.Tests"],
    "Galaxy.Sdk.Tests": {
        ("SdkLifecycleTests", "BuiltRuntimeConnectsAndSurvivesUnknownRawCall"),
        ("SdkTcpTests", "BuiltRuntimeAuthenticatesWithGeneratedTokenAndExits"),
    },
}
WIRE_SCENARIOS = frozenset({
    "events-001", "framing-001", "framing-002", "handshake-001", "handshake-002",
    "handshake-003", "handshake-004", "launch-001", "launch-002", "launch-003",
    "launch-004", "lifecycle-001", "messaging-001", "messaging-002", "options-002",
    "sessions-001",
})
SESSION_LIFECYCLE_SCENARIOS = frozenset({"sessions-003"})
RIDS = (
    "linux-x64", "linux-arm64", "linux-musl-x64", "linux-musl-arm64",
    "osx-arm64", "win-x64", "win-arm64",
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
            if len(definitions) != 1 or not definitions[0].get("id"):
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


def verify_wire(report, rid, required=WIRE_SCENARIOS, checkpoint="P02"):
    if report.tag != "testsuites" or report.get("name") != "conformance.dotnet":
        raise ValueError(f"{rid}: expected the .NET runner's wire JUnit report")
    passed = set()
    for case in report.findall("testsuite/testcase"):
        scenario, separator, _ = case.get("name", "").partition(": ")
        if not separator or scenario not in required:
            continue
        if (case.get("classname") != "dotnet" or scenario in passed
                or any(case.find(tag) is not None for tag in ("failure", "error", "skipped"))):
            raise ValueError(f"{rid}: expected one passing .NET wire result for {scenario}")
        passed.add(scenario)
    if missing := required - passed:
        raise ValueError(f"{rid}: missing {checkpoint} wire scenarios: {', '.join(sorted(missing))}")


def verify(directory, rids):
    expected = {(f"{project}.{cls}", method) for project, cases in CASES.items()
                for cls, method in cases}
    for rid in rids:
        evidence = directory / f"checkpoint-p02-{rid}"
        suite = ET.parse(evidence / "checkpoint.xml").getroot()
        cases = suite.findall("testcase")
        observed = {(case.get("classname"), case.get("name")) for case in cases}
        if (suite.tag != "testsuite" or suite.get("name") != "checkpoint-p02"
                or suite.get("hostname") != rid or suite.get("tests") != str(len(expected))
                or any(suite.get(key) != "0" for key in ("failures", "errors", "skipped"))
                or len(cases) != len(expected) or observed != expected
                or any(suite.findall(f".//{tag}") for tag in ("failure", "error", "skipped"))):
            raise ValueError(f"{rid}: incomplete or failing checkpoint-p02 evidence")
        wire = ET.parse(evidence / "wire.xml").getroot()
        verify_wire(wire, rid)
        verify_wire(wire, rid, SESSION_LIFECYCLE_SCENARIOS, "p03-session-lifecycle")
        print(f"{rid}: {len(cases)} checkpoint tests (including p03-a0, p03-a and p03-sdk-tool), "
              f"{len(WIRE_SCENARIOS)} P02 wire scenarios, and p03-session-lifecycle passed")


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
        parser.exit(1, f"checkpoint evidence: {error}\n")


if __name__ == "__main__":
    main()
