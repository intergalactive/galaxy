"""Check VSTest discovery and execution parity for reviewed CI test tiers."""

import argparse
from collections import Counter
import json
from pathlib import Path, PureWindowsPath
import subprocess
from tempfile import TemporaryDirectory
from xml.etree import ElementTree


ROOT = Path(__file__).resolve().parents[1]
CLEAN_BUILD_TESTS = (
    "Galaxy.Base.Tests.BuildAndAnalyzerTests.TwoCleanBuilds_ProduceByteIdenticalAssemblies",
    "Galaxy.SchemaGen.Tests.BundleTests.CleanReleaseBuildsHaveIdenticalAssembliesAndEmbeddedBundles",
)
CLEAN_BUILD_FILTER = "Cost=CleanBuild&(" + "|".join(
    f"FullyQualifiedName={name}" for name in CLEAN_BUILD_TESTS) + ")"
SECONDARY_FILTER = "Cost!=CleanBuild|(" + "&".join(
    f"FullyQualifiedName!={name}" for name in CLEAN_BUILD_TESTS) + ")"
PORTABLE_FILTER = "CiScope=PrPortable"
PER_RID_FILTER = "CiScope!=PrPortable"
PR_FILTERS = {
    "pr-per-rid": PER_RID_FILTER,
    "pr-per-rid-secondary": f"({PER_RID_FILTER})&({SECONDARY_FILTER})",
}
PORTABLE_ASSEMBLIES = {f"Galaxy.{suite}.Tests.dll" for suite in
                       ("Architecture", "SchemaGen", "Runtime.Replay", "StringCatalog")}
TIERS = ("linux-proof", "secondary", *PR_FILTERS)
DISCOVERY_MESSAGE = "TestRequestSender.OnDiscoveryMessageReceived: Received message: "
SELECTION = "out/clean-build-tier.json"
DEFERRED_THEORIES = ("Xunit.Sdk.XunitTheoryTestCase,", "Xunit.Sdk.SkippableTheoryTestCase,")


def test_assemblies(root):
    framework = ElementTree.parse(root / "test.runsettings").findtext(".//TargetFrameworkVersion")
    result = []
    for entry in ElementTree.parse(root / "Galaxy.slnx").iter("Project"):
        path = root / entry.attrib["Path"]
        project = ElementTree.parse(path)
        if project.findtext(".//IsTestProject") != "true":
            continue
        name = project.findtext(".//AssemblyName") or path.stem
        assembly = path.parent / "bin" / "Release" / framework / f"{name}.dll"
        if not assembly.is_file():
            raise ValueError(f"Missing Release test assembly: {assembly.relative_to(root)}")
        result.append(assembly)
    if not result:
        raise ValueError("No test assemblies in Galaxy.slnx")
    return result


def read_discovery(log, assemblies, deferred=None):
    # The pinned SDK's discovery protocol reports stable IDs, including theory rows.
    cases, expected, completed = [], 0, 0
    with log.open(encoding="utf-8") as stream:
        for line in stream:
            if DISCOVERY_MESSAGE not in line:
                continue
            message = json.loads(line.split(DISCOVERY_MESSAGE, 1)[1])
            payload = message["Payload"]
            if message["MessageType"] == "TestDiscovery.TestFound":
                cases.extend(payload)
            elif message["MessageType"] == "TestDiscovery.Completed":
                if payload["IsAborted"] or payload["TotalTests"] < 0:
                    raise ValueError("VSTest discovery aborted")
                cases.extend(payload["LastDiscoveredTests"] or ())
                expected += payload["TotalTests"]
                completed += 1
    if not completed or expected != len(cases):
        raise ValueError("VSTest discovery evidence is incomplete")
    records = Counter((Path(case["Source"]), case["Id"], case["FullyQualifiedName"]) for case in cases)
    if any(source not in assemblies or not test_id or not name for source, test_id, name in records):
        raise ValueError("Unrecognized VSTest discovery record")
    if deferred is not None:
        for case in cases:
            # xUnit v2 reports one case ID for every execution row of a delayed theory.
            if any(prop["Key"]["Id"] == "XunitTestCaseSerialization"
                   and prop["Value"].startswith(DEFERRED_THEORIES)
                   for prop in case["Properties"]):
                deferred.add((Path(case["Source"]), case["Id"], case["FullyQualifiedName"]))
    return records


def discover(root, assemblies, log, case_filter=None, deferred=None):
    command = ["dotnet", "vstest", *map(str, assemblies), "/ListTests",
               f"/Settings:{root / 'test.runsettings'}", f"/Diag:{log}"]
    if case_filter:
        command.append(f"/TestCaseFilter:{case_filter}")
    result = subprocess.run(command, cwd=root, capture_output=True, text=True, timeout=120)
    if result.returncode:
        raise ValueError(f"VSTest discovery failed: {(result.stderr or result.stdout)[-2000:]}")
    return read_discovery(log, assemblies, deferred)


def require_parity(full, clean, secondary, assemblies):
    if {source for source, _, _ in full} != set(assemblies):
        raise ValueError("Full discovery did not find tests in every solution test assembly")
    if Counter({name: 1 for name in CLEAN_BUILD_TESTS}) != Counter(
            name for (_, _, name), count in clean.items() for _ in range(count)):
        raise ValueError("Clean-build discovery did not find exactly the two reviewed tests")
    if clean.keys() & secondary.keys() or full != clean + secondary:
        raise ValueError("Tier discovery is not a complete, disjoint partition of full discovery")


def pr_retained_cases(full, portable, clean, assemblies):
    if not portable or any(source.name not in PORTABLE_ASSEMBLIES for source, _, _ in portable):
        raise ValueError("Portable tests must belong to a reviewed assembly")
    if portable.keys() & clean.keys() or portable + clean - full:
        raise ValueError("Portable or clean-build discovery is not a disjoint subset of full discovery")
    if clean and Counter({name: 1 for name in CLEAN_BUILD_TESTS}) != Counter(
            name for (_, _, name), count in clean.items() for _ in range(count)):
        raise ValueError("Clean-build discovery did not find exactly the two reviewed tests")
    retained = full - portable - clean
    if {source for source, _, _ in retained} != set(assemblies):
        raise ValueError("PR tier must retain tests in every solution test assembly")
    return retained


def test_key(source, test_id, name):
    return PureWindowsPath(source).name.casefold(), test_id.casefold(), name


def write_selection(path, tier, selection, deferred):
    path.write_text(json.dumps({
        "tier": tier,
        "cases": [test_key(*case) for case in selection.elements()],
        "deferred": sorted(test_key(*case) for case in deferred),
    }), encoding="utf-8")


def trx_results(reports):
    for report in reports:
        root = ElementTree.parse(report)
        definitions = {}
        for unit in root.findall("./{*}TestDefinitions/{*}UnitTest"):
            method = unit.find("./{*}TestMethod")
            test_id = unit.attrib["id"].casefold()
            if method is None:
                raise ValueError(f"Missing TRX method definition in {report.name}: {test_id}")
            key = test_key(method.attrib["codeBase"], test_id,
                           f'{method.attrib["className"]}.{method.attrib["name"]}')
            if definitions.setdefault(test_id, key) != key:
                raise ValueError(f"Conflicting TRX definitions in {report.name}: {test_id}")
        for result in root.findall("./{*}Results/{*}UnitTestResult"):
            key = definitions[result.attrib["testId"].casefold()]
            reason = result.findtext("./{*}Output/{*}ErrorInfo/{*}Message") or ""
            yield key, result.attrib["outcome"], reason.strip()


def require_execution(tier, expected, deferred, results):
    seen = Counter()
    for key, outcome, reason in results:
        if key not in expected:
            if tier == "linux-proof":
                continue
            raise ValueError(f"Unexpected {tier} TRX case: {key[2]} ({key[1]})")
        explicit_skip = outcome in ("NotExecuted", "Skipped") and reason
        if outcome != "Passed" and not (tier != "linux-proof" and explicit_skip):
            raise ValueError(f"{tier} TRX case {key[2]} has unacceptable outcome: {outcome}")
        seen[key] += 1
    for key, count in expected.items():
        if seen[key] < count or (key not in deferred and seen[key] != count):
            raise ValueError(f"{tier} TRX case {key[2]} ({key[1]}): expected {count}, got {seen[key]}")


def verify_trx(root, tier):
    evidence = json.loads((root / SELECTION).read_text(encoding="utf-8"))
    expected = Counter(map(tuple, evidence["cases"]))
    deferred = set(map(tuple, evidence["deferred"]))
    if evidence["tier"] != tier or not expected or not deferred <= expected.keys():
        raise ValueError("Missing or mismatched tier selection evidence")
    if tier == "linux-proof" and (deferred or expected.total() != len(CLEAN_BUILD_TESTS)
                                 or {key[2] for key in expected} != set(CLEAN_BUILD_TESTS)):
        raise ValueError("Selection evidence does not name both clean-build proofs")
    require_execution(tier, expected, deferred, trx_results(root.glob("test/*/TestResults/*.trx")))
    print(f"Verified {tier} execution from TRX.")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_mutually_exclusive_group()
    commands.add_argument("--secondary-filter", action="store_true", help="Print the reviewed VSTest filter")
    commands.add_argument("--pr-filter", choices=tuple(PR_FILTERS), help="Print the PR VSTest filter")
    commands.add_argument("--record", choices=TIERS, help="Save the verified selection")
    commands.add_argument("--verify-trx", choices=TIERS, help="Verify actual test results")
    args = parser.parse_args()
    if args.secondary_filter:
        print(SECONDARY_FILTER)
        return
    if args.pr_filter:
        print(PR_FILTERS[args.pr_filter])
        return
    if args.verify_trx:
        verify_trx(ROOT, args.verify_trx)
        return
    assemblies = test_assemblies(ROOT)
    if len({test_key(path, "", "")[0] for path in assemblies}) != len(assemblies):
        raise ValueError("Test assembly names must be unique for TRX comparison")
    scratch = ROOT / "out"
    scratch.mkdir(exist_ok=True)
    deferred = set()
    with TemporaryDirectory(prefix="tier-discovery-", dir=scratch) as directory:
        logs = Path(directory)
        if args.record in PR_FILTERS:
            full = discover(ROOT, assemblies, logs / "full.log", deferred=deferred)
            portable = discover(ROOT, assemblies, logs / "portable.log", PORTABLE_FILTER)
            clean = (discover(ROOT, assemblies, logs / "clean.log", CLEAN_BUILD_FILTER)
                     if args.record == "pr-per-rid-secondary" else Counter())
            if args.record == "pr-per-rid-secondary" and not clean:
                raise ValueError("No clean-build proofs were discovered")
            retained = pr_retained_cases(full, portable, clean, assemblies)
            write_selection(ROOT / SELECTION, args.record, retained, deferred & retained.keys())
            print(f"VSTest PR tier: {retained.total()} retained of {full.total()} "
                  f"({portable.total()} portable, {clean.total()} clean-build).")
            return
        full = discover(ROOT, assemblies, logs / "full.log")
        clean = discover(ROOT, assemblies, logs / "clean.log", CLEAN_BUILD_FILTER)
        secondary = discover(ROOT, assemblies, logs / "secondary.log", SECONDARY_FILTER, deferred)
    require_parity(full, clean, secondary, assemblies)
    if args.record:
        primary = args.record == "linux-proof"
        write_selection(ROOT / SELECTION, args.record, clean if primary else secondary, set() if primary else deferred)
    print(f"VSTest ID parity: {full.total()} full = {clean.total()} clean-build + "
          f"{secondary.total()} secondary across {len(assemblies)} assemblies")


if __name__ == "__main__":
    try:
        main()
    except (ValueError, KeyError, OSError, ElementTree.ParseError, subprocess.TimeoutExpired) as exc:
        raise SystemExit(str(exc)) from exc
