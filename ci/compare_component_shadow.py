"""Compare saved advisory plans with completed, full-matrix PR attempts."""

import argparse
from collections import Counter, defaultdict
from datetime import date
from io import BytesIO
import json
from pathlib import Path
import re
import subprocess
from urllib.parse import urlencode
from zipfile import BadZipFile, ZipFile

from checkpoint_p02 import RIDS
from ci_history import BAD, COHORT_STEP, PRODUCT_JOB, PUBLISH_STEPS, REPO, api, cohort_metadata, load_reports, report_key
from ci_metrics import EXECUTABLES, phase_sequence
from component_shadow import BROAD_CANDIDATE, SHA, expected_reports, product_directory
from report_scheduled_failure import ANSI, LOG_PREFIX, gh, normalize_timeouts


REPORT_STEPS = {"trx": "Upload TRX and test hang diagnostics",
                "checkpoint-p01": "Upload P01 JUnit report",
                "checkpoint-p02": "Upload P02 JUnit report"}
SELECTION_FIELDS = {"reason", "rids", "wire", "publish", "suites", "catalog_suites",
                    "components", "compile", "reports"}
PLAN_ARTIFACT = "component-shadow-attempt-1"
TIMING_ARTIFACTS = {f"ci-timing-{rid}-attempt-1": rid for rid in RIDS}
MAX_ARTIFACT_BYTES = 2 * 1024 * 1024
UNUSABLE_POLICIES = {"stale-graph", "invalid-or-unavailable-policy"}
EVIDENCE_ERRORS = (BadZipFile, OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError)
CONFIRMED_FAILURES = BAD - {"cancelled"}
PUBLISH_ARTIFACT_STEPS = PUBLISH_STEPS | {"Require exactly the selected publish forms"}
PRODUCT_STEPS = {
    f"Build, test, and optionally publish and verify ({host})"
    for host in ("Unix native host", "Alpine musl container", "Windows")
}
PHASE_MARKER = re.compile(r"ci-phase: (\S+) ([1-9][0-9]*)")
WIRE_VERIFY_STEP = "Verify the wire CLI using the product build"


def unique_strings(values):
    return (isinstance(values, list) and all(isinstance(value, str) for value in values)
            and len(set(values)) == len(values))


def valid_coverage(plan):
    return (unique_strings(plan["rids"]) and set(plan["rids"]) <= set(RIDS)
            and type(plan["wire"]) is bool and isinstance(plan["publish"], dict)
            and set(plan["publish"]) <= set(plan["rids"])
            and all(value in (["aot"], ["r2r"], ["aot", "r2r"]) for value in plan["publish"].values()))


def valid_selection(plan):
    return (plan["version"] == 1 and plan["event"] == "pull_request"
            and type(plan["pr"]) is int and plan["pr"] > 0
            and all(isinstance(plan.get(name), str) and SHA.fullmatch(plan[name])
                    for name in ("head", "base", "checkout"))
            and ((isinstance(plan.get("merge_base"), str) and SHA.fullmatch(plan["merge_base"]))
                 or ("merge_base" not in plan and "candidates" not in plan and plan["reason"] == "stale-graph"))
            and isinstance(plan.get("policy"), str) and re.fullmatch(r"[a-f0-9]{64}", plan["policy"])
            and all(unique_strings(plan[key]) for key in ("suites", "catalog_suites", "reports"))
            and set(plan["suites"]) <= set(plan["catalog_suites"])
            and plan["catalog_suites"] and isinstance(plan["components"], dict)
            and valid_coverage(plan))


def product_log_phase(repo, job, rid, selected):
    try:
        log = gh(repo, f"actions/jobs/{job['id']}/logs", "--allow-escape-sequences")
    except (OSError, UnicodeError, subprocess.SubprocessError):
        return None
    positions = {phase: index for index, phase in enumerate(phase_sequence(rid, True, selected, True))}
    last, timestamp = None, 0
    for line in log.splitlines():
        if match := PHASE_MARKER.fullmatch(LOG_PREFIX.sub("", ANSI.sub("", line))):
            phase, at = match[1], int(match[2])
            if (phase not in positions or at < timestamp
                    or (last is not None and positions[phase] <= positions[last])):
                return None
            last, timestamp = phase, at
    return last


def publish_failure(rid, job, report, candidate, read_log_phase):
    def failed(step):
        return step["conclusion"] in {"failure", "timed_out"} or (
            job["conclusion"] == "timed_out" and not job.get("queue_timeout")
            and step["conclusion"] == "cancelled" and step.get("started_at"))

    cohorts = [match for step in job["steps"] if (match := COHORT_STEP.fullmatch(step["name"]))]
    selected = (("aot", "r2r") if len(cohorts) != 1 or cohorts[0][3] is None else
                tuple(form for form, value in zip(("aot", "r2r"), cohorts[0].groups()[2:]) if value == "true"))
    omitted = set(selected) - set(candidate)
    if not omitted:
        return None
    if any(step["name"] in PUBLISH_ARTIFACT_STEPS and failed(step) for step in job["steps"]):
        return "publish artifact" if omitted == set(selected) else None
    if not any(step["name"] in PRODUCT_STEPS and failed(step) for step in job["steps"]):
        return None
    phase = None
    if report is not None and report.get("invalid_markers") == 0 and report.get("missing_phases") == []:
        phase = report.get("unfinished_phase")
    if phase not in phase_sequence(rid, True, selected, True) and read_log_phase is not None:
        phase = read_log_phase(job, rid, selected)
    if not phase:
        return None
    form, _, binary = phase.partition(":")
    if binary in EXECUTABLES and form in omitted:
        return phase
    if phase in {"verify", "package"} and omitted == set(selected):
        return phase
    return None


def compare_selection(run, attempt, plan, jobs, reports, read_log_phase=None):
    if not valid_selection(plan):
        if plan.get("reason") in UNUSABLE_POLICIES:
            raise ValueError(f"{plan['reason']}: missing usable plan identity or catalog")
        raise ValueError("invalid or unclassifiable plan")
    if (run["event"] != "pull_request" or run.get("run_attempt", attempt) != attempt
            or plan["run"] != run["id"] or plan["attempt"] != attempt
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
    missed_details, missed_rids = set(), set()
    if plan["reason"] in UNUSABLE_POLICIES:
        gaps.append(f"shadow policy: {plan['reason']}")
    if plan.get("merge_base") is None:
        gaps.append("legacy stale graph plan did not record merge base")
    conclusion = run["conclusion"]
    if conclusion == "cancelled":
        gaps.append("attempt cancelled")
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
        confirmed = job["conclusion"] if job["conclusion"] in CONFIRMED_FAILURES else None
        if job["conclusion"] == "cancelled":
            gaps.append(f"{rid}: job cancelled without a confirmed timeout")
            if any(steps.get(name) == "failure" for name in PRODUCT_STEPS | PUBLISH_ARTIFACT_STEPS):
                confirmed = "failure"
        omitted_rid = rid not in chosen_rids
        if confirmed and omitted_rid:
            missed.add(f"{rid}: {confirmed}")
            missed_rids.add(rid)
        for prefix, step in REPORT_STEPS.items():
            if steps.get(step) == "success":
                seen_reports.add(f"{prefix}-{rid}")
        report = reports.get((run["id"], attempt, rid))
        if report is not None and (report["head_sha"] != plan["head"] or report.get("sha") != plan["checkout"]):
            report = None
        if rid in chosen_rids and (phase := publish_failure(
                rid, job, report, plan["publish"].get(rid, ()), read_log_phase)):
            missed.add(f"{rid}: missed {phase} failure")
        if report is None:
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
            if suite["failed"]:
                detail = f"{rid}/{name}: {suite['failed']} failed"
                if omitted_rid:
                    missed.add(f"{rid}: {confirmed or 'suite failure'}")
                    missed_rids.add(rid)
                    missed_details.add(detail)
                elif name not in chosen_suites:
                    missed.add(detail)
            if suite["cases"] < 1 or suite["other"] or suite["passed"] + suite["failed"] == 0:
                gaps.append(f"{rid}: empty, duplicate or unrecognized suite evidence")
                continue
            observed.add(name)
            suite_hits[name] += 1
            if rid in baseline_rids:
                baseline_suites.add(name)
        if absent := inventory - observed:
            gaps.append(f"{rid}: missing suites {', '.join(sorted(absent))}")
        if confirmed and tests["failed"] == 0 and rid in chosen_rids:
            gaps.append(f"{rid}: failed outside categorized suites")
    for job in jobs:
        if job["name"] == "Wire conformance":
            if job["conclusion"] == "success":
                seen_reports.add("junit-conformance-wire")
            elif job["conclusion"] == "cancelled":
                gaps.append("Wire: job cancelled without a confirmed timeout")
                if not plan["wire"] and any(step["name"] == WIRE_VERIFY_STEP
                                            and step["conclusion"] in {"failure", "timed_out"}
                                            for step in job["steps"]):
                    missed.add("Wire: verification failed before cancellation")
            elif job["conclusion"] in CONFIRMED_FAILURES and not plan["wire"]:
                missed.add(f"Wire: {job['conclusion']}")
    if missing := (set(plan["reports"]) | set(expected_reports(RIDS, False))) - seen_reports:
        gaps.append(f"missing expected reports: {', '.join(sorted(missing))}")
    missing_publish, omitted_publish = compare_publish_coverage(
        plan["publish"], published, None if existing is None else existing["publish"])
    if missing_publish:
        gaps.append(f"publish not observed on {', '.join(missing_publish)}")
    failed_jobs = {job["name"] for job in jobs if job["conclusion"] in CONFIRMED_FAILURES}
    if any(not PRODUCT_JOB.fullmatch(name) and name not in ("gate", "Wire conformance")
           for name in failed_jobs) or failed_jobs == {"gate"}:
        gaps.append("failed non-product check requires review")
    omissions = {
        "rids": sorted(baseline_rids - chosen_rids),
        "suites": sorted(baseline_suites - chosen_suites),
        "publish": omitted_publish,
        "wire": (existing is None or existing["wire"]) and "junit-conformance-wire" in seen_reports and not plan["wire"],
    }
    return {"run": run["id"], "pr": plan["pr"], "attempt": attempt, "merge_base": plan.get("merge_base"),
            "conclusion": conclusion,
            "policy": plan["policy"], "reason": plan["reason"],
            "counterfactual_full_label": under_override,
            "existing_without_full_label": existing,
            "full_matrix": full_matrix, "candidate_rids": plan["rids"], "actual_rids": sorted(executed),
            "candidate_publish": plan["publish"], "actual_publish_uploads": sorted(published),
            "actual_publish_forms": published,
            "candidate_suites": plan["suites"], "observed_suite_hits": dict(suite_hits),
            "expected_reports": plan["reports"], "observed_reports": sorted(seen_reports),
            "omissions": omissions, "missed": sorted(missed), "missed_details": sorted(missed_details),
            "missed_rids": sorted(missed_rids),
            "gaps": sorted(set(gaps))}


def compare_publish_coverage(expected, published, baseline=None):
    def pairs(coverage):
        return {(rid, form) for rid, forms in coverage.items() for form in forms}

    desired_forms = pairs(expected)
    observed_forms = pairs(published)
    baseline_forms = observed_forms if baseline is None else observed_forms & pairs(baseline)
    missing = sorted(f"{rid}/{form}" for rid, form in desired_forms - observed_forms)
    omitted = sorted(f"{rid}/{form}" for rid, form in baseline_forms - desired_forms)
    return missing, omitted


def compare(run, attempt, plan, jobs, reports, read_log_phase=None):
    phases = {}

    def log_phase(job, rid, forms):
        key = rid, tuple(forms)
        if key not in phases:
            phases[key] = read_log_phase(job, rid, forms)
        return phases[key]

    read = log_phase if read_log_phase is not None else None
    row = compare_selection(run, attempt, plan, jobs, reports, read)
    if "product_directories" in plan:
        directories = plan["product_directories"]
        if not unique_strings(directories) or any(
                product_directory(directory + "/file") != directory for directory in directories):
            raise ValueError("invalid product directories")
        row["product_directories"] = directories
    if BROAD_CANDIDATE in plan.get("candidates", {}):
        broad = plan["candidates"][BROAD_CANDIDATE]
        fields = SELECTION_FIELDS | {"policy"}
        if not isinstance(broad, dict) or not fields <= broad.keys() or broad.keys() - fields - {"without_full_label"}:
            raise ValueError("invalid broad shadow selection")
        selection = {key: value for key, value in plan.items() if key != "without_full_label"}
        selection.update(broad)
        if row["counterfactual_full_label"] != ("without_full_label" in broad):
            raise ValueError("inconsistent broad shadow override")
        sample = compare_selection(run, attempt, selection, jobs, reports, read)
        row["candidates"] = {BROAD_CANDIDATE: {key: sample[key] for key in (
            "policy", "reason", "candidate_rids", "candidate_suites", "omissions",
            "missed", "missed_rids", "missed_details", "gaps",
        )}}
    return row


def summarize(plans, rows):
    def totals():
        return {"qualifying": set(), "missed": 0, "retry_missed": 0}

    def rollout(values):
        return {"qualifying_full_prs": len(values["qualifying"]), "missed_failures": values["missed"],
                "retry_missed_failures": values["retry_missed"]}

    cohorts = defaultdict(lambda: {**totals(), "hits": Counter(), "selected": Counter(),
                                   "by_candidate": defaultdict(totals)})
    candidates = defaultdict(lambda: defaultdict(lambda: {**totals(), "per_directory": defaultdict(totals)}))

    def rid_counts(counter, selection, row):
        misses = len(selection["missed_rids"])
        if row["attempt"] != 1:
            counter["retry_missed"] += misses
        else:
            counter["missed"] += misses
            if (row["full_matrix"] and row["conclusion"] in {"success", "failure"}
                    and not selection["gaps"] and selection["omissions"]["rids"]):
                counter["qualifying"].add(row["pr"])

    for plan, row in zip(plans, rows):
        for name, selection in {"existing": row, **row.get("candidates", {})}.items():
            if selection["reason"] in UNUSABLE_POLICIES:
                continue
            counts = candidates[name][selection["policy"]]
            rid_counts(counts, selection, row)
            for directory in row.get("product_directories", []):
                rid_counts(counts["per_directory"][directory], selection, row)
        cohort = cohorts[row["policy"]]
        if row["reason"] in UNUSABLE_POLICIES:
            continue
        candidate = cohort["by_candidate"][row["reason"]]
        if row["attempt"] != 1:
            cohort["retry_missed"] += len(row["missed"])
            candidate["retry_missed"] += len(row["missed"])
            continue
        cohort["missed"] += len(row["missed"])
        candidate["missed"] += len(row["missed"])
        if not row["full_matrix"] or row["conclusion"] not in ("success", "failure"):
            continue
        if not row["gaps"] and any(row["omissions"].values()):
            cohort["qualifying"].add(row["pr"])
            candidate["qualifying"].add(row["pr"])
        components = plan.get("without_full_label", plan)["components"]
        cohort["hits"].update(components.keys())
        cohort["selected"].update(name for name, why in components.items() if why != "outside-closure")
    return {
        "missed_failures": sum(cohort["missed"] for cohort in cohorts.values()),
        "retry_missed_failures": sum(cohort["retry_missed"] for cohort in cohorts.values()),
        "rid_candidates": {
            name: {digest: {**rollout(counts), "per_directory": {
                directory: rollout(values) for directory, values in sorted(counts["per_directory"].items())
            }} for digest, counts in sorted(policies.items())}
            for name, policies in sorted(candidates.items())
        },
        "per_policy": {
            digest: {**rollout(cohort),
                     "by_candidate": {name: rollout(candidate) for name, candidate in
                                      sorted(cohort["by_candidate"].items())},
                     "component_hits": {name: {"selected": cohort["selected"][name],
                                               "full_samples": cohort["hits"][name],
                                               "selection_rate": round(cohort["selected"][name] / cohort["hits"][name], 4)}
                                        for name in sorted(cohort["hits"])}}
            for digest, cohort in sorted(cohorts.items())
        },
    }


def download_json(repo, artifact, filename):
    if type(artifact["id"]) is not int or artifact["id"] < 1:
        raise ValueError("invalid artifact ID")
    if not 0 < artifact["size_in_bytes"] <= MAX_ARTIFACT_BYTES:
        raise ValueError("artifact exceeds download bound")
    archive = subprocess.check_output(
        ["gh", "api", "--hostname", "github.com", "--allow-escape-sequences",
         f"repos/{repo}/actions/artifacts/{artifact['id']}/zip"], timeout=25,
    )
    if len(archive) > MAX_ARTIFACT_BYTES:
        raise ValueError("artifact exceeds download bound")
    with ZipFile(BytesIO(archive)) as bundle:
        entries = bundle.infolist()
        if (len(entries) != 1 or entries[0].filename != filename
                or entries[0].file_size > MAX_ARTIFACT_BYTES):
            raise ValueError(f"expected one bounded {filename} member")
        result = json.loads(bundle.read(entries[0]))
    if not isinstance(result, dict):
        raise ValueError(f"expected an object in {filename}")
    return result


def attempt_jobs(repo, run_id, attempt):
    page = api(repo, f"actions/runs/{run_id}/attempts/{attempt}/jobs?per_page=100")
    if page["total_count"] > len(page["jobs"]):
        raise ValueError("job count exceeds evidence collection bound")
    jobs = []
    for job in page["jobs"]:
        if job["conclusion"] == "cancelled" and (PRODUCT_JOB.fullmatch(job["name"]) or job["name"] == "Wire conformance"):
            try:
                job = next(normalize_timeouts(repo, (job,)))
            except (OSError, ValueError, subprocess.SubprocessError):
                # Keep other jobs' evidence when annotations cannot be read.
                pass
        jobs.append(job)
    return jobs


def attempt_details(repo, run, attempt):
    return run if run["run_attempt"] == attempt else api(repo, f"actions/runs/{run['id']}/attempts/{attempt}")


def collect_attempt(repo, run, attempt, plan, reports):
    origin = attempt_details(repo, run, attempt)
    return compare(origin, attempt, plan, attempt_jobs(repo, run["id"], attempt), reports,
                   lambda job, rid, forms: product_log_phase(repo, job, rid, forms))


def recent_evidence(repo, since, limit):
    query = urlencode({"event": "pull_request", "status": "completed",
                       "created": f">={since}", "per_page": limit})
    page = api(repo, f"actions/workflows/ci.yml/runs?{query}")
    runs = page["workflow_runs"][:limit]
    plans, rows, issues = [], [], []
    for run in runs:
        run_id = run["id"]
        source = {"run": run_id, "attempt": 1}
        try:
            artifacts = api(repo, f"actions/runs/{run_id}/artifacts?per_page=100")
            if artifacts["total_count"] > len(artifacts["artifacts"]):
                raise ValueError("artifact count exceeds evidence collection bound")
            named = defaultdict(list)
            for artifact in artifacts["artifacts"]:
                if not artifact["expired"]:
                    named[artifact["name"]].append(artifact)
            if len(named[PLAN_ARTIFACT]) != 1:
                raise ValueError("missing or duplicate first-attempt plan")
            plan = download_json(repo, named[PLAN_ARTIFACT][0], "component-shadow.json")
            reports = {}
            for name, rid in TIMING_ARTIFACTS.items():
                if not named[name]:
                    continue
                try:
                    if len(named[name]) != 1:
                        raise ValueError("duplicate timing artifact")
                    report = download_json(repo, named[name][0], "report.json")
                    key = report_key(report, {str(run_id)})
                    if key != (run_id, 1, rid):
                        raise ValueError("timing identity does not match artifact")
                    reports[key] = report
                except EVIDENCE_ERRORS as error:
                    issues.append({**source, "artifact": name, "reason": str(error)})
            rows.append(collect_attempt(repo, run, 1, plan, reports))
            plans.append(plan)
        except EVIDENCE_ERRORS as error:
            issues.append({**source, "reason": str(error)})
    return {"sample": {"since_utc": str(since), "limit": limit, "runs": len(runs),
                       "matching_runs": page["total_count"], "attempt": 1},
            "attempts": rows, "unclassifiable": issues, **summarize(plans, rows)}


def utc_date(value):
    if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", value):
        raise argparse.ArgumentTypeError("expected YYYY-MM-DD")
    try:
        return date.fromisoformat(value)
    except ValueError as error:
        raise argparse.ArgumentTypeError(str(error)) from error


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--repo", required=True, help="GitHub owner/repository")
    parser.add_argument("--reports", type=Path, help="Directory of saved artifacts for explicit run IDs")
    parser.add_argument("--recent", type=int, metavar="LIMIT", help="Collect first attempts from up to 100 completed PR runs")
    parser.add_argument("--since", type=utc_date, help="UTC creation date (inclusive), required with --recent")
    parser.add_argument("run", nargs="*", help="Up to 30 explicit RUN or RUN:ATTEMPT identifiers")
    args = parser.parse_args()
    if not REPO.fullmatch(args.repo):
        parser.error("Expected an owner/repository")
    if args.recent is not None:
        if not 1 <= args.recent <= 100 or not args.since or args.reports is not None or args.run:
            parser.error("--recent needs a limit of 1–100 and --since, without --reports or run IDs")
        print(json.dumps(recent_evidence(args.repo, args.since, args.recent), indent=2))
        return
    if (args.since or args.reports is None or not 1 <= len(args.run) <= 30
            or any(not re.fullmatch(r"[1-9]\d*(?::[1-9]\d*)?", item) for item in args.run)):
        parser.error("Explicit comparison requires --reports and 1–30 positive run or run:attempt IDs")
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
            plan = stored[(run_id, attempt)][0]
            rows.append(collect_attempt(args.repo, run, attempt, plan, reports))
            plans.append(plan)
        except (ValueError, KeyError, TypeError, subprocess.SubprocessError) as error:
            issues.append({"run": run_id, "attempt": attempt, "reason": str(error)})
    print(json.dumps({"attempts": rows, "unclassifiable": issues, **summarize(plans, rows)}, indent=2))


if __name__ == "__main__":
    main()
