#!/usr/bin/env python3
"""Build and check a local PR candidate without changing hosted CI."""

import argparse
import json
from pathlib import Path
import subprocess
import sys
import uuid
from xml.etree import ElementTree as ET


ROOT = Path(__file__).resolve().parents[1]


def test_projects(root):
    solution = ET.parse(root / "Galaxy.slnx")
    paths = (Path(project.attrib["Path"]) for project in solution.iter("Project"))
    return {path.stem: path for path in paths
            if path.parts[0] == "test" and path.stem.endswith(".Tests")}


def parse_args(argv, suites):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--suite", action="append", choices=sorted(suites),
                        help="run this solution test project (repeatable; default: all)")
    parser.add_argument("--filter", help="VSTest filter for the selected suites (must match tests)")
    args = parser.parse_args(argv)
    if args.filter is not None and (not args.suite or not args.filter.strip()):
        parser.error("--filter requires a nonempty filter and at least one --suite")
    return args


def executed_tests(report):
    try:
        with report.open("rb") as stream:
            trx = ET.parse(stream)
        counters = trx.find("./{*}ResultSummary/{*}Counters")
        executed = int(counters.get("executed", "0")) if counters is not None else 0
        if executed > 0 and trx.find("./{*}Results/{*}UnitTestResult") is not None:
            return executed
    except (OSError, ET.ParseError, ValueError) as error:
        raise ValueError(f"{report}: missing or invalid TRX ({error})") from error
    raise ValueError(f"{report}: no tests executed")


def main(argv=None):
    try:
        projects = test_projects(ROOT)
        args = parse_args(argv, projects)
        if not projects:
            raise ValueError("Galaxy.slnx contains no test projects")
        pinned = json.loads((ROOT / "global.json").read_text(encoding="utf-8"))["sdk"]["version"]
        sdk = subprocess.check_output(["dotnet", "--version"], cwd=ROOT, text=True).strip()
        if sdk != pinned:
            raise ValueError(f"Expected .NET SDK {pinned} from global.json, got {sdk}")

        def dotnet(*arguments):
            subprocess.run(["dotnet", *arguments], cwd=ROOT, check=True)

        dotnet("build", "Galaxy.slnx", "-c", "Release", "-nr:false")
        dotnet("run", "--project", "tools/Galaxy.StringCatalog", "-c", "Release", "--no-build",
               "--", "verify")

        results = ROOT / "artifacts" / "preflight" / uuid.uuid4().hex
        results.mkdir(parents=True)
        print(f"Preflight test results: {results}", flush=True)
        filter_args = ["--filter", args.filter] if args.filter else []
        for name in dict.fromkeys(args.suite or projects):
            report = f"{name}.trx"
            dotnet("test", str(projects[name]), "-c", "Release", "--no-build", "-m:1",
                   "--blame-hang-timeout", "10m", "--blame-hang-dump-type", "none",
                   "--results-directory", str(results), "--logger", f"trx;LogFileName={report}",
                   *filter_args)
            print(f"{name}: {executed_tests(results / report)} executed", flush=True)
    except (OSError, subprocess.CalledProcessError, ET.ParseError, ValueError) as error:
        print(f"Preflight failed: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
