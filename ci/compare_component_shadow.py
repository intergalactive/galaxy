"""Compare saved advisory plans with completed, full-matrix PR attempts."""

import argparse
from collections import Counter, defaultdict
import json
from pathlib import Path
import re
import subprocess

from checkpoint_p02 import RIDS
from ci_history import BAD, PRODUCT_JOB, REPO, api, cohort_metadata, load_reports
from component_shadow import SHA, expected_reports


REPORT_STEPS = {"trx": "Upload TRX and test hang diagnostics",
                "checkpoint-p01": "Upload P01 JUnit report",
                "checkpoint-p02": "Upload P02 JUnit report"}
SELECTION_FIELDS = {"reason", "rids", "wire", "publish", "suites", "catalog_suites",
                    "components", "compile", "reports"}


def unique_strings(values):
    return (isinstance(values, list) and all(isinstance(value, str) for value in values)
            and len(set(values)) == len(values))


def valid_coverage(plan):
    return (unique_strings(plan["rids"]) and set(plan["rids"]) <= set(RIDS)
            and type(plan["wire"]) is bool and isinstance(plan["publish"], dict)
            and set(plan["publish"]) <= set(plan["rids"])
            and all(value == ["aot", "r2r"] for value in plan["publish"].values()))


def valid_selection(plan):
    return (plan["version"] == 1 and plan["event"] == "pull_request"
            and type(plan["pr"]) is int and plan["pr"] > 0
            and all(SHA.fullmatch(plan[name]) for name in ("head", "base", "checkout", "merge_base"))
            and re.fullmatch(r"[a-f0-9]{64}", plan["policy"])
            and all(unique_strings(plan[key]) for key in ("suites", "catalog_suites", "reports"))
            and set(plan["suites"]) <= set(plan["catalog_suites"])
            and plan["catalog_suites"] and isinstance(plan["components"], dict)
            and valid_coverage(plan))


def compare(run, attempt, plan, jobs, reports):
    if not valid_selection(plan):
        raise ValueError("invalid or unclassifiable plan")
    if (run["event"] != "pull_request" or plan["run"] != run["id"] or plan["attempt"] != attempt
            or run["head_sha"] not in (plan["head"], plan["checkout"])):
        raise ValueError("stale plan or run identity mismatch")
    if run.get("pull_requests") and plan["pr"] not in {pr["number"] for pr in run["pull_requests"]}:
        raise ValueError("PR number does not match the run")
    under_override = "without_full_label" in plan
    existing = None
    if under_override:
        choice = plan["without_full_label"]
        if (plan["reason"] != "full-label" or "ci:full" not in plan["labels"]
                or not isinstance(choice, dict) or set(choice) != SELECTION_FIELDS):
            raise ValueError("counterfactual without an actual full override")
        selection = {**plan, **choice}
        if not valid_selection(selection):
            raise ValueError("invalid counterfactual")
        plan = selection
        existing = plan.get("existing_without_full_label")
        if (not isinstance(existing, dict) or set(existing) != {"rids", "wire", "publish"}
                or not valid_coverage(existing)):
            raise ValueError("missing or invalid deployed coverage without full override")
    native = {}
    for job in jobs:
        if match := PRODUCT_JOB.fullmatch(job["name"]):
            rid = match[1]
            if rid in native:
                raise ValueError(f"duplicate job for {rid}")
            native[rid] = job
    executed = {rid for rid, job in native.items() if job["conclusion"] not in ("skipped", None)
                and (job["conclusion"] != "cancelled" or any(
                    step.get("started_at") and step["conclusion"] != "skipped" for step in job["steps"]))}
    gaps, missed, suite_hits = [], set(), Counter()
    full_matrix = executed == set(RIDS) and all(job.get("run_attempt", attempt) == attempt for job in native.values())
    if not full_matrix:
        gaps.append("not a complete seven-RID attempt")
    gate = [job for job in jobs if job["name"] == "gate"]
    if len(gate) != 1 or gate[0]["conclusion"] not in ("success", "failure"):
        gaps.append("missing or incomplete gate result")
    seen_reports, published = set(), {}
    chosen_rids, chosen_suites, inventory = map(set, (plan["rids"], plan["suites"], plan["catalog_suites"]))
    baseline_rids = executed if existing is None else executed & set(existing["rids"])
    baseline_suites = set()
    for rid in sorted(executed & set(RIDS)):
        job = native[rid]
        steps = {step["name"]: step["conclusion"] for step in job["steps"]}
        _, _, forms = cohort_metadata(job, None, None)
        if forms:
            published[rid] = forms
        red = job["conclusion"] in BAD
        if red and rid not in chosen_rids:
            missed.add(f"{rid}: {job['conclusion']}")
        for prefix, step in REPORT_STEPS.items():
            if steps.get(step) == "success":
                seen_reports.add(f"{prefix}-{rid}")
        report = reports.get((run["id"], attempt, rid))
        if report is None or report["head_sha"] != plan["head"] or report.get("sha") != plan["checkout"]:
            gaps.append(f"{rid}: missing or stale suite evidence")
            continue
        tests = report["tests"]
        if tests["malformed"] != 0:
            gaps.append(f"{rid}: malformed TRX")
        observed, identified = set(), set()
        for suite in tests["assemblies"]:
            suffix = f"-results-{rid}"
            name = suite["report"].removesuffix(suffix)
            if not suite["report"].endswith(suffix) or name in identified or name not in inventory:
                gaps.append(f"{rid}: empty, duplicate or unrecognized suite evidence")
                continue
            identified.add(name)
            if suite["failed"] and (rid not in chosen_rids or name not in chosen_suites):
                missed.add(f"{rid}/{name}: {suite['failed']} failed")
            if suite["cases"] < 1 or suite["other"] or suite["passed"] + suite["failed"] == 0:
                gaps.append(f"{rid}: empty, duplicate or unrecognized suite evidence")
                continue
            observed.add(name)
            suite_hits[name] += 1
            if rid in baseline_rids:
                baseline_suites.add(name)
        if absent := inventory - observed:
            gaps.append(f"{rid}: missing suites {', '.join(sorted(absent))}")
        if red and tests["failed"] == 0 and rid in chosen_rids:
            gaps.append(f"{rid}: failed outside categorized suites")
    for job in jobs:
        if job["name"] == "Wire conformance":
            if job["conclusion"] == "success":
                seen_reports.add("junit-conformance-wire")
            elif job["conclusion"] in BAD and not plan["wire"]:
                missed.add(f"Wire: {job['conclusion']}")
    if missing := (set(plan["reports"]) | set(expected_reports(RIDS, False))) - seen_reports:
        gaps.append(f"missing expected reports: {', '.join(sorted(missing))}")
    desired_forms = {(rid, form) for rid, forms in plan["publish"].items() for form in forms}
    observed_forms = {(rid, form) for rid, forms in published.items() for form in forms}
    if missing := {f"{rid}/{form}" for rid, form in desired_forms - observed_forms}:
        gaps.append(f"publish not observed on {', '.join(sorted(missing))}")
    failed_jobs = {job["name"] for job in jobs if job["conclusion"] in BAD}
    if any(not PRODUCT_JOB.fullmatch(name) and name not in ("gate", "Wire conformance")
           for name in failed_jobs) or failed_jobs == {"gate"}:
        gaps.append("failed non-product check requires review")
    baseline_forms = observed_forms if existing is None else observed_forms & {
        (rid, form) for rid, forms in existing["publish"].items() for form in forms
    }
    omissions = {
        "rids": sorted(baseline_rids - chosen_rids),
        "suites": sorted(baseline_suites - chosen_suites),
        "publish": sorted(f"{rid}/{form}" for rid, form in baseline_forms - desired_forms),
        "wire": (existing is None or existing["wire"]) and "junit-conformance-wire" in seen_reports and not plan["wire"],
    }
    return {"run": run["id"], "pr": plan["pr"], "attempt": attempt, "policy": plan["policy"], "reason": plan["reason"],
            "counterfactual_full_label": under_override,
            "existing_without_full_label": existing,
            "full_matrix": full_matrix, "candidate_rids": plan["rids"], "actual_rids": sorted(executed),
            "candidate_publish": plan["publish"], "actual_publish_uploads": sorted(published),
            "actual_publish_forms": published,
            "candidate_suites": plan["suites"], "observed_suite_hits": dict(suite_hits),
            "expected_reports": plan["reports"], "observed_reports": sorted(seen_reports),
            "omissions": omissions, "missed": sorted(missed), "gaps": sorted(set(gaps))}


def summarize(plans, rows):
    cohorts = defaultdict(lambda: {"hits": Counter(), "selected": Counter(), "qualifying": set(), "missed": 0})
    for plan, row in zip(plans, rows):
        cohort = cohorts[row["policy"]]
        cohort["missed"] += len(row["missed"])
        if not row["full_matrix"]:
            continue
        if not row["gaps"] and any(row["omissions"].values()):
            cohort["qualifying"].add(row["pr"])
        components = plan.get("without_full_label", plan)["components"]
        cohort["hits"].update(components.keys())
        cohort["selected"].update(name for name, why in components.items() if why != "outside-closure")
    return {
        "missed_failures": sum(cohort["missed"] for cohort in cohorts.values()),
        "per_policy": {
            digest: {"qualifying_full_prs": len(cohort["qualifying"]), "missed_failures": cohort["missed"],
                     "component_hits": {name: {"selected": cohort["selected"][name],
                                               "full_samples": cohort["hits"][name]}
                                        for name in sorted(cohort["hits"])}}
            for digest, cohort in sorted(cohorts.items())
        },
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--repo", required=True, help="GitHub owner/repository")
    parser.add_argument("--reports", required=True, type=Path)
    parser.add_argument("run", nargs="+", help="Up to 30 explicit RUN or RUN:ATTEMPT identifiers")
    args = parser.parse_args()
    if (not REPO.fullmatch(args.repo) or not 1 <= len(args.run) <= 30
            or any(not re.fullmatch(r"[1-9]\d*(?::[1-9]\d*)?", item) for item in args.run)):
        parser.error("Expected an owner/repository and 1–30 positive run or run:attempt IDs")
    attempts = {(int(run), int(attempt or 1)) for run, _, attempt in (item.partition(":") for item in args.run)}
    stored = {}
    issues = []
    for path in sorted(args.reports.rglob("component-shadow.json")):
        try:
            plan = json.loads(path.read_text())
            identity = (plan["run"], plan["attempt"])
            if identity in attempts:
                stored.setdefault(identity, []).append(plan)
        except (OSError, ValueError, TypeError, KeyError) as error:
            issues.append({"file": str(path), "reason": str(error)})
    reports = load_reports(args.reports, {str(run) for run, _ in attempts})
    plans, rows, metadata = [], [], {}
    for run_id, attempt in sorted(attempts):
        try:
            if len(stored.get((run_id, attempt), [])) != 1:
                raise ValueError("missing or duplicate attempt-specific plan")
            if run_id not in metadata:
                metadata[run_id] = api(args.repo, f"actions/runs/{run_id}")
            run = metadata[run_id]
            if (run["path"].split("@")[0] != ".github/workflows/ci.yml"
                    or run["status"] != "completed" or attempt > run["run_attempt"]):
                raise ValueError("not a completed CI attempt")
            page = api(args.repo, f"actions/runs/{run_id}/attempts/{attempt}/jobs?per_page=100")
            if page["total_count"] > len(page["jobs"]):
                raise ValueError("job count exceeds evidence collection bound")
            plan = stored[(run_id, attempt)][0]
            rows.append(compare(run, attempt, plan, page["jobs"], reports))
            plans.append(plan)
        except (ValueError, KeyError, TypeError, subprocess.SubprocessError) as error:
            issues.append({"run": run_id, "attempt": attempt, "reason": str(error)})
    print(json.dumps({"attempts": rows, "unclassifiable": issues, **summarize(plans, rows)}, indent=2))


if __name__ == "__main__":
    main()
