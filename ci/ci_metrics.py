"""Summarize advisory product timing from phase markers, activity samples and TRX."""

import argparse
from collections import Counter, defaultdict
import json
from itertools import pairwise
import os
from pathlib import Path
import re
from xml.etree import ElementTree as ET

from checkpoint_p02 import RIDS


ENDS = {"done", "failed:test"}
EXECUTABLES = ("galaxy-runtime", "galaxy", "IdentityProbe")
PROBE_RIDS = {"linux-x64", "linux-musl-x64", "osx-arm64"}
DURATION = re.compile(r"(?:(\d+)\.)?(\d{1,2}):([0-5]\d):([0-5]\d(?:\.\d{1,7})?)")
QUALIFIED = re.compile(r"[\w.+`-]+")
SDK = re.compile(r"[0-9][A-Za-z0-9.+-]{0,47}")
IMAGE = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,79}")
BUILD_ACTIVITY = {"clock_fixture", "jit_fixture", "aot_fixture", "generator", "ilc", "crossgen"}
FIXTURE_ACTIVITY = {"clock_fixture", "jit_fixture", "aot_fixture"}
BUILD_SCOPES = {"build", "test", "connection_probe",
                *(f"{form}:{name}" for form in ("aot", "r2r") for name in EXECUTABLES)}


def phase_sequence(rid, native, forms, probe):
    phases = ["identity"]
    if native:
        phases += ["build", "catalog", "test", "test_evidence"]
    if probe and rid in PROBE_RIDS:
        phases.append("connection_probe")
    if forms:
        phases.extend(f"{form}:{name}" for name in EXECUTABLES for form in forms)
        phases.append("verify")
        if not rid.startswith("win-"):
            phases.append("package")
    return [*phases, "done"]


def read_phases(path, expected):
    positions = {phase: index for index, phase in enumerate(expected)}
    if "test_evidence" in positions:
        positions["failed:test"] = positions["test_evidence"]
    cache, markers, errors = "unknown", [], 0
    metadata, restore = {}, {}
    if path.is_file():
        for line in path.read_text(encoding="utf-8-sig").splitlines():
            try:
                marker = json.loads(line)
                if marker.get("cache") in ("warm", "cold"):
                    cache = marker["cache"]
                    continue
                if "sdk" in marker or "image" in marker:
                    metadata = {key: value if expression.fullmatch(value) else None
                                for key, expression in (("sdk", SDK), ("image", IMAGE))
                                if isinstance(value := marker.get(key), str)}
                    continue
                if marker.get("restore") in ("start", "end"):
                    if type(marker.get("at")) is int:
                        if marker["restore"] == "start":
                            restore.setdefault("start", marker["at"])
                        elif "start" in restore:
                            restore["end"] = marker["at"]
                    continue
                phase, at = marker["phase"], marker["at"]
                position = positions[phase]
                if type(at) is not int or at <= 0:
                    raise ValueError("Invalid marker")
                if markers and (
                    position <= markers[-1][2] or at < markers[-1][1] or markers[-1][0] in ENDS
                ):
                    raise ValueError("Out-of-order marker")
                markers.append((phase, at, position))
            except (KeyError, AttributeError, ValueError, TypeError):
                errors += 1
    phases = [
        {"name": phase, "seconds": markers[i + 1][1] - at
         if i + 1 < len(markers) and markers[i + 1][2] == position + 1 else None}
        for i, (phase, at, position) in enumerate(markers) if phase not in ENDS
    ]
    last = markers[-1][0] if markers else None
    observed = {position for _, _, position in markers}
    missing = [expected[i] for i in range(markers[-1][2] + 1) if i not in observed] if markers else []
    bounds = {phase: (at, at + item["seconds"])
              for (phase, at, _), item in zip(markers, phases)
              if phase in BUILD_SCOPES and item["seconds"] is not None}
    activity = sample_summary(path.with_name("activity.txt"), bounds)
    restore_seconds = None
    if "build" in bounds and "end" in restore:
        start, end = bounds["build"]
        if start <= restore["start"] <= restore["end"] <= end:
            restore_seconds = restore["end"] - restore["start"]
    return {
        "cache": cache,
        "complete": last == "done" and not errors and not missing,
        "invalid_markers": errors,
        "missing_phases": missing,
        "phases": phases,
        "unfinished_phase": last if last and last not in ENDS else None,
        "failed_phase": "test" if last == "failed:test" else None,
        "build_detail": {"sdk": metadata.get("sdk"), "image": metadata.get("image"),
                         "initial_restore_seconds": restore_seconds, "scopes": activity},
    }


def sample_summary(path, bounds):
    samples = []
    try:
        for line in path.read_text(encoding="utf-8-sig").splitlines():
            fields = line.split()
            if not fields or not re.fullmatch(r"[1-9]\d{0,11}", fields[0]):
                continue
            at, labels = int(fields[0]), frozenset(fields[1:])
            if labels <= BUILD_ACTIVITY and (not samples or at > samples[-1][0]):
                samples.append((at, labels))
    except (OSError, UnicodeError):
        return {}
    summary = defaultdict(Counter)
    for (start, before), (end, after) in pairwise(samples):
        if end - start > 4:
            continue
        # A sample represents its half of the interval to the next/previous
        # sample. Clip each half to the already measured outer phase.
        midpoint = (start + end) / 2
        for scope, (scope_start, scope_end) in bounds.items():
            for left, right, labels in ((start, midpoint, before), (midpoint, end, after)):
                seconds = min(right, scope_end) - max(left, scope_start)
                if seconds <= 0:
                    continue
                if scope not in ("build", "test"):
                    labels = labels - FIXTURE_ACTIVITY
                counts = summary[scope]
                counts["sampled_seconds"] += seconds
                if labels:
                    counts["classified_seconds"] += seconds
                if len(labels) > 1:
                    counts["overlap_seconds"] += seconds
                for label in labels:
                    counts[label] += seconds
    return {
        scope: {"sampled_seconds": counts["sampled_seconds"],
                "classified_seconds": counts["classified_seconds"],
                "overlap_seconds": counts["overlap_seconds"],
                "activity_seconds": {label: counts[label] for label in sorted(BUILD_ACTIVITY) if counts[label]}}
        for scope, counts in summary.items()
    }


def duration_seconds(value):
    if match := DURATION.fullmatch(value):
        days, hours, minutes, seconds = match.groups()
        return int(days or 0) * 86400 + int(hours) * 3600 + int(minutes) * 60 + float(seconds)
    return None


def trx_summary(directory):
    totals, methods, assemblies = Counter(), defaultdict(Counter), []
    malformed = 0
    for path in sorted(directory.glob("*.trx")):
        try:
            root = ET.parse(path).getroot()
            if root.tag.rsplit("}", 1)[-1] != "TestRun":
                raise ValueError("Not a VSTest report")
        except (ET.ParseError, OSError, ValueError):
            malformed += 1
            continue
        definitions = {}
        for test in root.findall(".//{*}TestDefinitions/{*}UnitTest"):
            method = test.find("{*}TestMethod")
            if method is not None:
                name = f"{method.get('className', '')}.{method.get('name', '')}"
                if QUALIFIED.fullmatch(name):
                    definitions[test.get("id")] = name
        counts, ids = Counter(), set()
        for result in root.findall(".//{*}Results/{*}UnitTestResult"):
            if test_id := result.get("testId"):
                ids.add(test_id)
            outcome = result.get("outcome", "").lower()
            category = {"passed": "passed", "failed": "failed", "notexecuted": "skipped"}.get(outcome, "other")
            counts[category] += 1
            counts["cases"] += 1
            elapsed = duration_seconds(result.get("duration", ""))
            if elapsed is None:
                counts["untimed"] += 1
            else:
                counts["case_seconds"] += elapsed
                if category != "skipped" and (name := definitions.get(result.get("testId"))):
                    metric = methods[name]
                    metric["timed_cases"] += 1
                    metric["seconds"] += elapsed
                    metric["max_seconds"] = max(metric["max_seconds"], elapsed)
        name = path.stem if QUALIFIED.fullmatch(path.stem) else "unknown"
        assemblies.append({"report": name, "test_ids": len(ids), **format_counts(counts)})
        totals.update(counts)
    slowest = sorted(methods.items(), key=lambda item: (-item[1]["seconds"], item[0]))[:20]
    return {
        **format_counts(totals), "malformed": malformed, "assemblies": assemblies,
        "slowest_methods": [
            {"method": name, "timed_cases": metric["timed_cases"], "seconds": round(metric["seconds"], 3),
             "max_seconds": round(metric["max_seconds"], 3)}
            for name, metric in slowest
        ],
    }


def format_counts(counts):
    return {**{field: counts[field] for field in ("cases", "passed", "failed", "skipped", "other", "untimed")},
            "case_seconds": round(counts["case_seconds"], 3)}


def render(report):
    tests = report["tests"]
    lines = [
        f"### Advisory CI timing ({report['rid']})",
        f"Plan: `{report['plan']}`; NuGet cache at script start: `{report['cache']}`; "
        f"hard ceiling: {report['ceiling_seconds'] // 60} min.",
        "",
        f"TRX: {len(tests['assemblies'])} report(s), {tests['malformed']} unreadable; "
        f"{tests['cases']} cases, {tests['failed']} failed, {tests['skipped']} skipped, "
        f"{tests['other']} other, {tests['untimed']} without durations.",
    ]
    if not report["complete"]:
        lines += ["Phase timing is incomplete; blank durations are not zero."]
    if report["missing_phases"]:
        lines += ["Missing markers: " + ", ".join(report["missing_phases"]) + "."]
    if phase := report["failed_phase"]:
        lines += [f"The `{phase}` phase failed."]
    if report["phases"]:
        lines += ["", "| Phase | Seconds |", "| --- | ---: |"]
        for phase in report["phases"]:
            seconds = phase["seconds"]
            lines += [f"| {phase['name']} | {seconds if seconds is not None else '—'} |"]
    if detail := report.get("build_detail"):
        if detail["initial_restore_seconds"] is not None:
            lines += ["", f"Initial restore proxy: {detail['initial_restore_seconds']} s within `build`."]
        if detail["scopes"]:
            lines += ["", "Sampled build activity (seconds; classes overlap):",
                      "", "| Outer phase | Sampled | Classified (union) | Activity |",
                      "| --- | ---: | ---: | --- |"]
            for scope, data in detail["scopes"].items():
                activity = ", ".join(f"{key}: {value:g}" for key, value in data["activity_seconds"].items())
                lines += [f"| {scope} | {data['sampled_seconds']:g} | {data['classified_seconds']:g} | {activity or '—'} |"]
    if tests["slowest_methods"]:
        lines += ["", "Slowest methods by summed case duration (not wall time):", ""]
        for test in tests["slowest_methods"][:5]:
            lines += [f"- `{test['method']}`: {test['seconds']:.1f} s ({test['timed_cases']} timed cases)"]
    return "\n".join(lines) + "\n"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("rid", choices=RIDS)
    args = parser.parse_args()
    directory = Path("artifacts/ci-metrics")
    directory.mkdir(parents=True, exist_ok=True)
    reason = os.environ.get("PLAN_REASON", "")
    legacy_publish = os.environ.get("RUN_PUBLISH", "true")
    forms = [form for form in ("aot", "r2r")
             if os.environ.get(f"RUN_PUBLISH_{form.upper()}", legacy_publish) == "true"]
    probe = os.environ.get("RUN_CONNECTION_TOKEN_PROBE") or legacy_publish or "true"
    expected = phase_sequence(args.rid, os.environ.get("RUNNER_MODE", "native") == "native",
                              forms, probe == "true")
    timings = read_phases(directory / "phases.jsonl", expected)
    tier = os.environ.get("CI_CLEAN_BUILD_TIER", "full")
    timings["build_detail"]["test_tier"] = tier if tier in ("full", "linux-proof", "secondary") else None
    timings["build_detail"]["connection_probe"] = "connection_probe" in expected
    report = {
        "version": 1, "rid": args.rid, "run": os.environ.get("GITHUB_RUN_ID"),
        "attempt": os.environ.get("GITHUB_RUN_ATTEMPT"),
        "sha": os.environ.get("EXPECTED_SHA") or os.environ.get("GITHUB_SHA"),
        "head_sha": os.environ.get("CI_HEAD_SHA"),
        "plan": reason if re.fullmatch(r"[a-z_-]{1,40}", reason) else "unknown",
        "publish": bool(forms),
        "publish_forms": forms,
        "ceiling_seconds": int(os.environ.get("CI_JOB_TIMEOUT_MINUTES", "30")) * 60,
        **timings,
        "tests": trx_summary(Path("artifacts/trx") / args.rid),
    }
    (directory / "report.json").write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    if summary := os.environ.get("GITHUB_STEP_SUMMARY"):
        with Path(summary).open("a", encoding="utf-8") as output:
            output.write(render(report))
    else:
        print(render(report), end="")


if __name__ == "__main__":
    main()
