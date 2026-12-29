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
DEFAULT_BASE = "refs/remotes/origin/main"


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
    parser.add_argument("--base", metavar="REF", default=DEFAULT_BASE,
                        help=f"PR target ref for the merge base (default: {DEFAULT_BASE})")
    parser.add_argument("--allow-dirty", action="store_true",
                        help="allow uncommitted changes for diagnostics only")
    args = parser.parse_args(argv)
    if args.filter is not None and (not args.suite or not args.filter.strip()):
        parser.error("--filter requires a nonempty filter and at least one --suite")
    return args


def git(*arguments, optional=False):
    result = subprocess.run(["git", *arguments], cwd=ROOT, text=True, stdout=subprocess.PIPE,
                            stderr=subprocess.DEVNULL if optional else None, check=not optional)
    return result.stdout.strip() if result.returncode == 0 else None


def candidate_identity(base_ref):
    head, tree = git("rev-parse", "HEAD", "HEAD^{tree}").splitlines()
    base = git("merge-base", "--", head, base_ref, optional=True)
    return base or "unavailable", head, tree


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
        dirty = bool(git("status", "--porcelain", "--untracked-files=normal"))
        if dirty and not args.allow_dirty:
            raise ValueError("Worktree is dirty; check git status. Remove stray untracked __pycache__ files, "
                             "commit or stash intended changes, or use --allow-dirty for diagnostics. "
                             "Run Python tests with PYTHONDONTWRITEBYTECODE=1 to avoid creating bytecode files.")
        base, head, tree = candidate_identity(args.base)
        identity = f"base_ref={json.dumps(args.base)} base={base} head={head} tree={tree}"
        print(f"Preflight candidate: {identity}", flush=True)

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
        suites = list(dict.fromkeys(args.suite or projects))
        for name in suites:
            report = f"{name}.trx"
            dotnet("test", str(projects[name]), "-c", "Release", "--no-build", "-m:1",
                   "--blame-hang-timeout", "10m", "--blame-hang-dump-type", "none",
                   "--results-directory", str(results), "--logger", f"trx;LogFileName={report}",
                   *filter_args)
            print(f"{name}: {executed_tests(results / report)} executed", flush=True)
        if candidate_identity(args.base) != (base, head, tree):
            raise ValueError("Base, HEAD or tree moved during preflight; rerun on the candidate you will push")
        final_dirty = bool(git("status", "--porcelain", "--untracked-files=normal"))
        if final_dirty and not args.allow_dirty:
            raise ValueError("Worktree became dirty during preflight; rerun on a clean candidate")
        worktree = "dirty (diagnostic only)" if dirty or final_dirty else "clean"
        print(f"Preflight evidence: {identity} | worktree={worktree} | Release build, catalog, tests passed"
              f" | suites={','.join(suites)} | filter={json.dumps(args.filter)}", flush=True)
    except (OSError, subprocess.CalledProcessError, ET.ParseError, ValueError) as error:
        print(f"Preflight failed: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
