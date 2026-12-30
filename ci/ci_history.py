"""Collect reviewed advisory CI aggregates from explicit Actions runs."""

import argparse
from collections import defaultdict
from datetime import datetime, timezone
import json
import math
from pathlib import Path
import re
import subprocess
import sys

from checkpoint_p02 import RIDS
from ci_metrics import BUILD_ACTIVITY, BUILD_SCOPES, IMAGE, QUALIFIED, SDK


ROOT = Path(__file__).resolve().parent
REPO = re.compile(r"[A-Za-z0-9._-]+/[A-Za-z0-9._-]+")
PRODUCT_JOB = re.compile(r"(?:Full product CI / )?Build and test ([\w-]+) / \1 \(native\)")
WIRE_JOBS = {"Wire conformance", "Full product CI / Wire conformance"}
COHORT_STEP = re.compile(r"CI cohort \(([a-z_-]+), ([1-9]\d*) min"
                         r"(?:, aot=(true|false), r2r=(true|false))?\) and advisory cutoffs")
PUBLISH_STEPS = {"Upload published executables (Unix tar.gz preserving +x mode)",
                 "Upload published executables (Windows)"}
OBJECT_ID = re.compile(r"[0-9a-f]{40}(?:[0-9a-f]{24})?")
BAD = {"failure", "timed_out", "cancelled", "startup_failure", "action_required"}


def api(repo, path):
    return json.loads(subprocess.check_output(
        ["gh", "api", "--hostname", "github.com", f"repos/{repo}/{path}"], timeout=25,
    ))


def stamp(value):
    return datetime.fromisoformat(value.replace("Z", "+00:00")).timestamp() if value else None


def elapsed(start, end):
    return round(end - start) if start is not None and end is not None and start <= end else None


def distributions(values):
    values = sorted(value for value in values if value is not None)
    if not values:
        return {"n": 0}
    return {"n": len(values), **{f"p{p}": values[math.ceil(p * len(values) / 100) - 1] for p in (50, 90, 95)}}


def cohort_metadata(job, legacy_plan, legacy_ceiling):
    steps = job.get("steps", [])
    matches = [match for step in steps if (match := COHORT_STEP.fullmatch(step["name"]))]
    plan, ceiling = (matches[0][1], int(matches[0][2]) * 60) if len(matches) == 1 else (legacy_plan, legacy_ceiling)
    uploads = [step["conclusion"] for step in steps if step["name"] in PUBLISH_STEPS]
    forms = None
    if "success" in uploads:
        if len(matches) == 1 and matches[0][3] is not None:
            forms = tuple(form for form, selected in zip(("aot", "r2r"), matches[0].groups()[2:])
                          if selected == "true") or None
        else:
            forms = ("aot", "r2r")
    elif uploads and set(uploads) == {"skipped"}:
        if len(matches) != 1 or matches[0].groups()[2:] in ((None, None), ("false", "false")):
            forms = ()
    return plan, ceiling, forms


def build_detail(report, phases):
    """Keep legacy timing usable even when optional build detail is absent or invalid."""
    data = report.get("build_detail") if report else None
    if not isinstance(data, dict):
        return {}
    sdk, image = data.get("sdk"), data.get("image")
    tier, probe = data.get("test_tier"), data.get("connection_probe")
    seconds = {}
    restore = data.get("initial_restore_seconds")
    if type(restore) is int and phases.get("build") is not None and 0 <= restore <= phases["build"]:
        seconds["build:initial_restore"] = restore
    scopes = data.get("scopes")
    if isinstance(scopes, dict):
        for scope in BUILD_SCOPES & scopes.keys():
            row, wall = scopes[scope], phases.get(scope)
            if not isinstance(row, dict) or wall is None:
                continue
            sampled, classified, overlap = (row.get(f"{field}_seconds")
                                            for field in ("sampled", "classified", "overlap"))
            activity = row.get("activity_seconds")
            if (not all(type(value) in (int, float) for value in (sampled, classified, overlap))
                    or not 0 <= overlap <= classified <= sampled <= wall or not isinstance(activity, dict)
                    or any(key not in BUILD_ACTIVITY or type(value) not in (int, float)
                           or not 0 < value <= classified for key, value in activity.items())):
                continue
            seconds.update({f"{scope}:{field}": value for field, value in
                            (("sampled", sampled), ("classified", classified), ("overlap", overlap), *activity.items())})
    return {
        "sdk": sdk if isinstance(sdk, str) and SDK.fullmatch(sdk) else None,
        "image": image if isinstance(image, str) and IMAGE.fullmatch(image) else None,
        "test_tier": tier if tier in ("full", "linux-proof", "secondary") else None,
        "connection_probe": probe if type(probe) is bool else None,
        "seconds": seconds,
    }


def build_distributions(legs):
    groups = defaultdict(list)
    for leg in legs:
        detail = leg["build_detail"]
        if detail.get("seconds"):
            groups[(leg["cache"], detail["sdk"], detail["image"], detail["test_tier"],
                    detail["connection_probe"])].append(detail["seconds"])
    return [
        {"cache": cache, "sdk": sdk, "image": image, "test_tier": tier, "connection_probe": probe,
         "seconds": {field: distributions(row.get(field) for row in rows)
                     for field in sorted({field for row in rows for field in row})}}
        for (cache, sdk, image, tier, probe), rows in sorted(groups.items(), key=lambda item: repr(item[0]))
    ]


def suite_ids(report):
    assemblies = report["tests"].get("assemblies") if report else None
    if not isinstance(assemblies, list):
        return {}
    return {entry["report"]: entry["test_ids"] for entry in assemblies
            if isinstance(entry, dict) and isinstance(entry.get("report"), str)
            and QUALIFIED.fullmatch(entry["report"])
            and type(entry.get("test_ids")) is int and entry["test_ids"] >= 0}


def observe(run, attempt, jobs, reports, seen, legacy_ceiling=None):
    native, failures = {}, []
    executed_rids = set()
    gate = None
    wire_selected = None
    for job in jobs:
        conclusion = job["conclusion"]
        name = job["name"]
        if name in WIRE_JOBS and conclusion is not None:
            wire_selected = conclusion != "skipped"
        if conclusion == "skipped":
            continue
        ready, start, end = (stamp(job.get(key)) for key in ("created_at", "started_at", "completed_at"))
        match = PRODUCT_JOB.fullmatch(name)
        if conclusion in BAD and end is not None:
            red = next((step for step in job.get("steps", []) if step["conclusion"] in BAD), None)
            failed_at = (stamp(red.get("completed_at")) if red else None) or end
            failures.append((failed_at, name, red["name"] if red else None, conclusion))
        if name in ("gate", "Full product CI / gate"):
            gate = (conclusion, end)
        if not match:
            continue
        rid = match[1]
        # A cancelled queued job can expose synthetic timestamps but no executed steps.
        started = conclusion == "success" or any(
            step.get("started_at") and step["conclusion"] != "skipped" for step in job.get("steps", [])
        )
        # A retry attempt re-lists jobs inherited from earlier attempts with identical timestamps.
        key = (rid, start, end)
        inherited = key in seen
        if started and start is not None and end is not None:
            seen.add(key)
        if started and not inherited:
            executed_rids.add(rid)
        if rid not in RIDS:
            continue
        if rid in native:
            raise ValueError(f"Duplicate native job for {rid}, run {run['id']} attempt {attempt}")
        report = reports.get((run["id"], attempt, rid))
        if report and report["head_sha"] != run["head_sha"]:
            report = None
        legacy_plan = "pr-legacy" if run["event"] == "pull_request" else run["event"]
        plan, ceiling, forms = cohort_metadata(job, legacy_plan, legacy_ceiling)
        runner_seconds = elapsed(start, end) if started and not inherited else None
        phases = {phase["name"]: phase["seconds"] for phase in report["phases"]} if report else {}
        closed_seconds = sum(value for value in phases.values() if value is not None)
        unassigned = (runner_seconds - closed_seconds
                      if phases and runner_seconds is not None and closed_seconds <= runner_seconds else None)
        native[rid] = {
            "outcome": conclusion, "queue_seconds": elapsed(ready, start) if started and not inherited else None,
            "runner_seconds": runner_seconds,
            "plan": plan,
            "cache": report["cache"] if report else "unknown",
            "publish": bool(forms) if forms is not None else None,
            "publish_forms": forms,
            "ceiling_seconds": ceiling,
            "phases": phases,
            "unassigned_runner_seconds": unassigned,
            "build_detail": build_detail(report, phases),
            "tests": {key: report["tests"][key] for key in ("cases", "skipped")} if report else {},
            "suite_test_ids": suite_ids(report),
            "unfinished_phase": report["unfinished_phase"] if report else None,
        }
    native_seconds = sum(leg["runner_seconds"] or 0 for leg in native.values())
    first = min(failures, key=lambda failure: (failure[0], failure[1]), default=None)
    verified = gate and gate[0] == "success" and all(leg["outcome"] == "success" for leg in native.values())
    gate_wall = elapsed(stamp(run["created_at"]), gate[1]) if attempt == 1 and gate else None
    issues = {}
    if attempt == 1 and verified and native:
        for field in ("publish", "ceiling_seconds", "runner_seconds"):
            if unknown := sorted(rid for rid, leg in native.items() if leg[field] is None):
                issues[field] = unknown
        if gate_wall is None:
            issues["gate_wall_seconds"] = ["gate"]
    return {
        "run": run["id"], "attempt": attempt, "event": run["event"],
        "gate": gate[0] if gate else None,
        "gate_wall_seconds": gate_wall,
        "wire_selected": wire_selected,
        "first_bad": {"at": datetime.fromtimestamp(first[0], timezone.utc).isoformat(),
                      "job": first[1], "step": first[2], "outcome": first[3]} if first else None,
        "native_seconds": native_seconds if attempt == 1 else None,
        "retry_native_seconds": native_seconds if attempt > 1 else None,
        "native": native,
        "executed_rids": sorted(executed_rids),
        "classification_issues": issues,
        "comparable": bool(attempt == 1 and verified and native and all(
            leg["runner_seconds"] is not None for leg in native.values()
        )),
    }


def aggregate(attempts, budgets):
    groups, rid_groups = defaultdict(list), defaultdict(list)
    rid_budget_samples = defaultdict(list)
    for row in attempts:
        if not row["comparable"]:
            continue
        legs = row["native"]
        plans = tuple(sorted({leg["plan"] for leg in legs.values()}))
        cohort = tuple(sorted(legs))
        published_forms = tuple(sorted((rid, leg["publish_forms"]) for rid, leg in legs.items() if leg["publish"])) if all(
            leg["publish"] is not None for leg in legs.values()
        ) else None
        key = (row["event"], plans, cohort, published_forms)
        groups[(*key, tuple(row["executed_rids"]), row["wire_selected"])].append(row)
        for rid, leg in legs.items():
            rid_key = (key, rid, leg["ceiling_seconds"])
            rid_groups[rid_key].append(leg)
            if not row["classification_issues"]:
                rid_budget_samples[rid_key].append(leg["runner_seconds"])
    return {
        "comparable_cohorts": [
            {"event": event, "plan": plans, "rids": cohort, "executed_rids": executed,
             "published": tuple(rid for rid, _ in forms) if forms is not None else None,
             "publish_forms": dict(forms) if forms is not None else None,
             "wire_selected": wire_selected,
             "gate_wall_seconds": distributions(row["gate_wall_seconds"] for row in rows),
             "native_seconds": distributions(row["native_seconds"] for row in rows),
             "advisory_budget": (
                 {"p90_gate": assess((row["gate_wall_seconds"] for row in rows if not row["classification_issues"]), "p90",
                                     budgets["reduced_publish_pr"]["p90_gate_seconds"], budgets),
                  "p50_native": assess((row["native_seconds"] for row in rows if not row["classification_issues"]), "p50",
                                       budgets["reduced_publish_pr"]["p50_native_seconds"], budgets)}
                 if event == "pull_request" and len(cohort) == len(executed) == 3 and forms else None
             )}
            for (event, plans, cohort, forms, executed, wire_selected), rows
            in sorted(groups.items(), key=lambda item: repr(item[0]))
        ],
        "per_rid": [
            {"event": key[0], "plan": key[1], "rids": key[2],
             "published": tuple(published_rid for published_rid, _ in key[3]) if key[3] is not None else None,
             "publish_forms": dict(key[3]) if key[3] is not None else None, "rid": rid,
             "queue_seconds": distributions(leg["queue_seconds"] for leg in legs),
             "runner_seconds": distributions(leg["runner_seconds"] for leg in legs),
             "unassigned_runner_seconds": distributions(leg["unassigned_runner_seconds"] for leg in legs),
             "phase_seconds": {
                 phase: distributions(leg["phases"].get(phase) for leg in legs)
                 for phase in sorted({phase for leg in legs for phase in leg["phases"]})
             },
             "test_counts": {
                 key: distributions(leg["tests"].get(key) for leg in legs) for key in ("cases", "skipped")
             },
             "suite_test_ids": {
                 name: distributions(leg["suite_test_ids"].get(name) for leg in legs)
                 for name in sorted({name for leg in legs for name in leg["suite_test_ids"]})
             },
             "phase_seconds_by_cache": {
                 cache: {phase: distributions(leg["phases"].get(phase) for leg in legs if leg["cache"] == cache)
                         for phase in sorted({phase for leg in legs if leg["cache"] == cache for phase in leg["phases"]})}
                 for cache in sorted({leg["cache"] for leg in legs if leg["phases"]})
             },
             "build_activity_by_environment": build_distributions(legs),
             "advisory_p90": (
                 assess(rid_budget_samples[key, rid, ceiling], "p90",
                        round(ceiling * budgets["full_native_p90_ceiling_fraction"]), budgets)
                 if ceiling and len(key[2]) == len(RIDS) and key[3] is not None else None
             )}
            for (key, rid, ceiling), legs in sorted(rid_groups.items(), key=lambda item: repr(item[0]))
        ],
        "unclassifiable_attempts": [
            {"run": row["run"], "attempt": row["attempt"], "missing": row["classification_issues"]}
            for row in attempts if row["classification_issues"]
        ],
        "first_attempts": sum(row["attempt"] == 1 for row in attempts),
        "retry_native_seconds": sum(row["retry_native_seconds"] or 0 for row in attempts),
        "non_green_attempts": [
            {"run": row["run"], "attempt": row["attempt"], "gate": row["gate"], "first_bad": row["first_bad"],
             "native_seconds": row["native_seconds"], "retry_native_seconds": row["retry_native_seconds"]}
            for row in attempts if row["gate"] != "success" or row["first_bad"]
        ],
    }


def assess(values, percentile, target, budgets):
    observed = distributions(values)
    if observed["n"] < budgets["minimum_samples"]:
        status = "insufficient-samples"
    else:
        status = "over" if observed[percentile] > target else "within"
    return {"target_seconds": target, "status": status}


def report_key(report, runs):
    if not isinstance(report, dict) or report.get("version") != 1:
        raise ValueError("invalid version or top-level report")
    if str(report.get("run")) not in runs:
        return None
    rid = report.get("rid")
    attempt = str(report.get("attempt"))
    if rid not in RIDS or not re.fullmatch(r"[1-9][0-9]*", attempt) or not OBJECT_ID.fullmatch(report["head_sha"]):
        raise ValueError("invalid report identity")
    if report["cache"] not in ("warm", "cold", "unknown") or type(report["complete"]) is not bool:
        raise ValueError("invalid report state")
    if report["unfinished_phase"] is not None and not isinstance(report["unfinished_phase"], str):
        raise ValueError("invalid unfinished phase")
    phases = report["phases"]
    if not isinstance(phases, list) or any(
        not isinstance(phase["name"], str) or
        (phase["seconds"] is not None and (type(phase["seconds"]) is not int or phase["seconds"] < 0))
        for phase in phases
    ):
        raise ValueError("invalid phase timings")
    if any(type(report["tests"][field]) is not int or report["tests"][field] < 0 for field in ("cases", "skipped")):
        raise ValueError("invalid test counts")
    return int(report["run"]), int(attempt), rid


def load_reports(directory, runs):
    reports = {}
    duplicates = set()
    if directory is not None:
        for path in sorted(directory.rglob("report.json")):
            try:
                report = json.loads(path.read_text(encoding="utf-8"))
                key = report_key(report, runs)
                if key is None:
                    continue
                if key in reports or key in duplicates:
                    reports.pop(key, None)
                    duplicates.add(key)
                    raise ValueError(f"duplicate report for {key}")
                reports[key] = report
            except (OSError, ValueError, TypeError, KeyError, RecursionError) as error:
                print(f"Ignoring CI timing report {path}: {error}", file=sys.stderr)
    return reports


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--repo", required=True, help="GitHub owner/repository")
    parser.add_argument("--reports", type=Path, help="Directory of downloaded ci-timing artifact reports")
    parser.add_argument("--observations", action="store_true", help="Include per-attempt and per-RID observations")
    parser.add_argument("run", nargs="+", help="1–30 explicit CI or nightly Actions run IDs")
    args = parser.parse_args()
    if not REPO.fullmatch(args.repo) or not all(re.fullmatch(r"[1-9][0-9]*", run) for run in args.run):
        parser.error("Expected an owner/repository and positive numeric run IDs")
    if len(args.run) > 30 or len(set(args.run)) != len(args.run):
        parser.error("Specify no more than 30 distinct runs")
    budgets = json.loads((ROOT / "ci-budgets.json").read_text(encoding="utf-8"))
    legacy_ceilings = budgets["historical_ceiling_seconds"].get(args.repo, {})
    reports = load_reports(args.reports, set(args.run))
    attempts = []
    for run_id in args.run:
        run = api(args.repo, f"actions/runs/{run_id}")
        if run["status"] != "completed" or run["path"].split("@")[0] not in (
            ".github/workflows/ci.yml", ".github/workflows/nightly-ci.yml",
        ):
            parser.error(f"Run {run_id} is not a completed product CI or nightly run")
        if not 1 <= run["run_attempt"] <= 10:
            parser.error(f"Run {run_id} exceeds the 10-attempt collection limit")
        seen = set()
        for attempt in range(1, run["run_attempt"] + 1):
            page = api(args.repo, f"actions/runs/{run_id}/attempts/{attempt}/jobs?per_page=100")
            if page["total_count"] > len(page["jobs"]):
                parser.error(f"Run {run_id} attempt {attempt} exceeds the 100-job collection limit")
            attempts.append(observe(run, attempt, page["jobs"], reports, seen, legacy_ceilings.get(run_id)))
    result = {"version": 1, "runs": args.run, **aggregate(attempts, budgets)}
    if args.observations:
        result["attempts"] = attempts
    print(json.dumps(result, indent=2))


if __name__ == "__main__":
    main()
