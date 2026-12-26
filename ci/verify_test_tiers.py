"""Check VSTest discovery parity for the two reviewed clean-build proofs."""

import argparse
from collections import Counter
import json
from pathlib import Path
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
DISCOVERY_MESSAGE = "TestRequestSender.OnDiscoveryMessageReceived: Received message: "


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


def read_discovery(log, assemblies):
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
    return records


def discover(root, assemblies, log, case_filter=None):
    command = ["dotnet", "vstest", *map(str, assemblies), "/ListTests",
               f"/Settings:{root / 'test.runsettings'}", f"/Diag:{log}"]
    if case_filter:
        command.append(f"/TestCaseFilter:{case_filter}")
    result = subprocess.run(command, cwd=root, capture_output=True, text=True, timeout=120)
    if result.returncode:
        raise ValueError(f"VSTest discovery failed: {(result.stderr or result.stdout)[-2000:]}")
    return read_discovery(log, assemblies)


def require_parity(full, clean, secondary, assemblies):
    if {source for source, _, _ in full} != set(assemblies):
        raise ValueError("Full discovery did not find tests in every solution test assembly")
    if Counter({name: 1 for name in CLEAN_BUILD_TESTS}) != Counter(
            name for (_, _, name), count in clean.items() for _ in range(count)):
        raise ValueError("Clean-build discovery did not find exactly the two reviewed tests")
    if clean.keys() & secondary.keys() or full != clean + secondary:
        raise ValueError("Tier discovery is not a complete, disjoint partition of full discovery")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--secondary-filter", action="store_true", help="Print the reviewed VSTest filter")
    args = parser.parse_args()
    if args.secondary_filter:
        print(SECONDARY_FILTER)
        return
    assemblies = test_assemblies(ROOT)
    scratch = ROOT / "out"
    scratch.mkdir(exist_ok=True)
    with TemporaryDirectory(prefix="tier-discovery-", dir=scratch) as directory:
        logs = Path(directory)
        full = discover(ROOT, assemblies, logs / "full.log")
        clean = discover(ROOT, assemblies, logs / "clean.log", CLEAN_BUILD_FILTER)
        secondary = discover(ROOT, assemblies, logs / "secondary.log", SECONDARY_FILTER)
    require_parity(full, clean, secondary, assemblies)
    print(f"VSTest ID parity: {full.total()} full = {clean.total()} clean-build + "
          f"{secondary.total()} secondary across {len(assemblies)} assemblies")


if __name__ == "__main__":
    try:
        main()
    except (ValueError, KeyError, OSError, subprocess.TimeoutExpired) as exc:
        raise SystemExit(str(exc)) from exc
