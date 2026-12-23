#!/usr/bin/env python3
"""Report red Actions jobs. --fixture PATH --dry-run exercises the same logic offline."""

import argparse
from collections import Counter
import hashlib
import io
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import xml.etree.ElementTree as ET
import zipfile


LABEL = "scheduled-failure"
RED = {"failure", "timed_out", "startup_failure", "action_required"}
LOG_PREFIX = re.compile(r"^\d{4}-\d\d-\d\dT\S+\s+")
ANSI = re.compile(r"\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\))")
ERROR = re.compile(r"##\[error\]|(?:^|[\s\[])(?:error|fail(?:ed|ure|ing|s)?|exception)\b", re.I)
TOOL_DIAGNOSTIC = re.compile(r"^galaxy-[a-z0-9]+(?:-[a-z0-9]+)*:\s*(\S.*)", re.I)
SUMMARY_FIELD = r"""[a-z][\w-]*=(?:'[^']*'|"[^"]*"|[^,\s]+)"""
TOOL_SUMMARY = re.compile(rf"{SUMMARY_FIELD}(?:,\s*{SUMMARY_FIELD})+\.?", re.I)
LOG_NOISE = re.compile(r"^(?:error:\s*)?(?:Process completed with exit code -?\d+\b|"
                       r"dotnet-install(?:\.sh)?:|(?:download\s+)?progress:|##\[(?:group|endgroup|debug)\])", re.I)
VOLATILE_NUMBER = re.compile(r"(?<![\w])\d+(?:[.,]\d+)*(?![\w])")


def job_error(job, log):
    lines = [LOG_PREFIX.sub("", line).strip() for line in ANSI.sub("", log).splitlines()]
    tool_errors, errors, tool_messages = [], [], []
    for line in lines:
        text = line.removeprefix("##[error]").strip()
        if not text or LOG_NOISE.match(text):
            continue
        tool = TOOL_DIAGNOSTIC.match(text)
        if tool and TOOL_SUMMARY.fullmatch(tool[1]):
            continue
        marked = line.startswith("##[error]") or ERROR.search(tool[1] if tool else text)
        if marked:
            (tool_errors if tool else errors).append(text)
        elif tool:
            tool_messages.append(text)
    first = next(iter(tool_errors or errors or tool_messages), None)
    if not first:
        step = next((step["name"] for step in job.get("steps", []) if step.get("conclusion") in RED), None)
        first = f"Step failed: {step}" if step else f"Job conclusion: {job['conclusion']}"
    tail = [line for line in lines if line and not line.startswith(("##[group]", "##[endgroup]"))]
    return first[:1000], "\n".join(tail[-15:])[-3000:]


def fingerprint(workflow, job, first_error):
    normalized = VOLATILE_NUMBER.sub("", first_error)
    raw = json.dumps([workflow, job, " ".join(normalized.split())])
    return hashlib.sha1(raw.encode(), usedforsecurity=False).hexdigest()


def may_file(run, ref):
    return (ref == "refs/heads/main" and run["head_branch"] == "main"
            and run["event"] in {"schedule", "workflow_dispatch"})


def previous_scheduled_run(run, history):
    return max((candidate for candidate in history
                if candidate["run_number"] < run["run_number"]
                and candidate["event"] == "schedule" and candidate["head_branch"] == "main"
                and candidate["status"] == "completed"),
               key=lambda candidate: candidate["run_number"], default=None)


def normalized_job_name(name):
    return name.split(" / ", 1)[-1]


def plan(run, jobs, logs, previous_jobs, issues, ref):
    if run.get("conclusion") == "cancelled":
        return "Run cancelled; no issues filed.", []

    previous_results = {job["name"]: job["conclusion"] for job in previous_jobs}
    previous_counts = Counter(map(normalized_job_name, previous_results))
    current_counts = Counter(normalized_job_name(job["name"]) for job in jobs)
    previous_aliases = {normalized_job_name(name): result for name, result in previous_results.items()
                        if previous_counts[normalized_job_name(name)] == 1}
    summary = [f"## {run['name']} failure report", run["html_url"]]
    writes = []
    seen = set()
    for job in jobs:
        if job["conclusion"] not in RED:
            continue
        name = job["name"]
        first, tail = job_error(job, logs.get(str(job["id"]), ""))
        summary += [f"- {name}: {job['conclusion']}", f"\n    {first}\n"]
        if not may_file(run, ref):
            continue
        marker = f"<!-- galaxy-sched-fp:{fingerprint(run['name'], name, first)} -->"
        if marker in seen:
            continue
        seen.add(marker)
        issue = next((issue for issue in issues if "pull_request" not in issue
                      and marker in (issue.get("body") or "")), None)
        details = f"Workflow: {run['name']}\n\nJob: {name}\n\nRun: {run['html_url']}"
        if issue:
            writes.append((f"issues/{issue['number']}/comments", {"body": f"Still failing.\n\n{details}"}))
        else:
            log_block = "\n".join(f"    {line}" for line in (tail or "(log unavailable)").splitlines())
            title = f"{run['name']}: {name} failed"
            alias = normalized_job_name(name)
            # Different reusable callers can have the same child job name.
            alias_result = previous_aliases.get(alias) if current_counts[alias] == 1 else None
            previous_result = previous_results.get(name, alias_result)
            writes.append(("issues", {
                "title": title[:240],
                "labels": [LABEL, "bug", "P0" if previous_result == "success" else "P1"],
                "body": f"{marker}\n{details}\n\nFirst error:\n\n    {first}\n\nLog tail:\n\n{log_block}\n",
            }))
    if len(summary) == 2:
        summary.append("No red jobs.")
    if not may_file(run, ref):
        summary.append("Issues are filed only for scheduled or manually dispatched runs on main.")
    return "\n\n".join(summary), writes


def gh(repo, path, *args, payload=None, method="POST", binary=False):
    command = ["gh", "api", f"repos/{repo}/{path}", *args]
    if payload is not None:
        command += ["--method", method, "--input", "-"]
    return subprocess.run(command, input=json.dumps(payload) if payload is not None else None,
                          capture_output=True, text=not binary, check=True, timeout=60).stdout


def pages(repo, path, key=None):
    for page in json.loads(gh(repo, path, "--paginate", "--slurp")):
        yield from page[key] if key else page


def collect(repo, run_id, ref):
    run_path = f"actions/runs/{run_id}"
    run = json.loads(gh(repo, run_path))
    jobs = list(pages(repo, f"{run_path}/jobs?filter=latest&per_page=100", "jobs"))
    logs, previous_jobs, issues = {}, [], []
    if run.get("conclusion") == "cancelled" or not any(job["conclusion"] in RED for job in jobs):
        return run, jobs, logs, previous_jobs, issues

    for job in jobs:
        if job["conclusion"] in RED:
            try:
                # Capture terminal control codes for sanitizing, never for display.
                logs[str(job["id"])] = gh(repo, f"actions/jobs/{job['id']}/logs", "--allow-escape-sequences")
            except (subprocess.CalledProcessError, subprocess.TimeoutExpired) as exc:
                print(f"Could not read log for {job['name']}: {exc}", file=sys.stderr)
    if may_file(run, ref):
        workflow = run["workflow_id"]
        previous = previous_scheduled_run(
            run, pages(repo, f"actions/workflows/{workflow}/runs?branch=main&event=schedule&status=completed&per_page=100",
                       "workflow_runs"),
        )
        if previous:
            previous_jobs = list(pages(repo, f"actions/runs/{previous['id']}/jobs?filter=latest&per_page=100", "jobs"))
        issues = list(pages(repo, f"issues?state=open&labels={LABEL}&per_page=100"))
    return run, jobs, logs, previous_jobs, issues


PRODUCT_PREFIX = "Full product CI / "
RID_JOB = re.compile(r"([\w-]+-(?:x64|arm64)) \((?:native|cross-build-only)\)")
NIGHTLY_ISSUE = re.compile(r"<!-- galaxy-nightly:(\d+):([a-f0-9]{64}):([a-f0-9]{64}) -->")
NIGHTLY_EVENT = re.compile(r"<!-- galaxy-nightly-(bad|clean):(\d+):(\d+) -->")
LOG_TEST = re.compile(r"^\s*(?:##\[error\]\s*)?Failed\s+(\S.*?)\s+\[(?:<\s*)?(?:\d+[.,]?\d*\s*(?:ms|s|m|h)\s*)+\]\s*$")
TRX_UPLOAD = "Upload TRX and test hang diagnostics"


def product_leg(name):
    if not name.startswith(PRODUCT_PREFIX):
        return None
    name = name.removeprefix(PRODUCT_PREFIX)
    rid = RID_JOB.fullmatch(name)
    return rid[1] if rid else name


def failed_step(job):
    return next((step for step in job.get("steps", []) if step.get("conclusion") in RED), {})


def nightly_key(workflow, leg, kind, identifier):
    raw = json.dumps([workflow, leg, kind, identifier])
    return hashlib.sha256(raw.encode()).hexdigest()


def case_identity(display, method="", test_id=""):
    display = ANSI.sub("", display).strip()
    if not display:
        return f"testId: {test_id}" if test_id else method
    name, separator, arguments = display.partition("(")
    if method and method.endswith(f".{name.rstrip()}"):
        name = method
    return name.rstrip() + separator + arguments


def trx_failures(data):
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        for entry in archive.infolist():
            if not entry.filename.endswith(".trx"):
                continue
            with archive.open(entry) as file:
                root = ET.parse(file).getroot()
            methods = {test.get("id"): method
                       for test in root.findall("./{*}TestDefinitions/{*}UnitTest")
                       if (method := test.find("./{*}TestMethod")) is not None}
            ids_by_case, failures = {}, []
            for result in root.findall("./{*}Results/{*}UnitTestResult"):
                test_id = result.get("testId", "")
                method = methods.get(test_id)
                qualified = (f"{method.get('className')}.{method.get('name')}"
                             if method is not None and method.get("className") and method.get("name") else "")
                identity = case_identity(result.get("testName", ""), qualified, test_id)
                if identity:
                    ids_by_case.setdefault(identity, set()).add(test_id)
                    if result.get("outcome") in {"Failed", "Timeout", "Error"}:
                        failures.append((identity, test_id))
            for identity, test_id in failures:
                # The console and TRX normally share the same case display name.
                # Use the ID when distinct TRX cases have indistinguishable display names.
                yield f"{identity} [testId: {test_id}]" if test_id and len(ids_by_case[identity]) > 1 else identity


def job_failures(job, log, tests):
    if not tests:
        # VSTest console output is the fallback when the leg could not upload TRX.
        tests = {case_identity(match[1]) for line in ANSI.sub("", log).splitlines()
                 if (match := LOG_TEST.fullmatch(LOG_PREFIX.sub("", line)))}
    if tests:
        return [("test", name) for name in sorted(tests)]
    return [("step", failed_step(job).get("name", "Job setup"))]


def product_jobs(jobs):
    groups = {}
    for job in jobs:
        if (leg := product_leg(job["name"])) is not None:
            groups.setdefault(leg, []).append(job)
    return {leg: group[0] for leg, group in groups.items() if len(group) == 1}


def completed_green(job):
    return job is not None and job["status"] == "completed" and job["conclusion"] == "success"


def product_failures(jobs):
    missing_trx = any(
        RID_JOB.fullmatch(job["name"].removeprefix(PRODUCT_PREFIX)) and job["conclusion"] in RED
        and any(step["name"] == TRX_UPLOAD and step.get("conclusion") in RED | {"cancelled", "skipped"}
                for step in job.get("steps", []))
        for job in jobs.values()
    )
    for leg, job in jobs.items():
        if job["conclusion"] not in RED:
            continue
        if leg == "gate" and any(other["conclusion"] in RED | {"cancelled", "skipped"}
                                 for name, other in jobs.items() if name != leg):
            continue
        if leg == "OS coverage" and missing_trx and failed_step(job).get("name") in {
            "Download all TRX artifacts", "Verify every OS-gated test executed on at least one leg",
        }:
            continue
        yield leg, job


def attempt_jobs(repo, run, attempt):
    path = f"actions/runs/{run['id']}/attempts/{attempt}/jobs?per_page=100"
    return product_jobs(pages(repo, path, "jobs"))


def nightly_history(repo, run):
    path = f"actions/workflows/{run['workflow_id']}/runs?branch=main&per_page=50"
    for page in range(1, 21):
        candidates = json.loads(gh(repo, f"{path}&page={page}"))["workflow_runs"]
        for candidate in candidates:
            if candidate["run_number"] < run["run_number"] and may_file(candidate, "refs/heads/main"):
                yield candidate
        if len(candidates) < 50:
            return


def last_executions(repo, run, jobs, legs):
    executions = {leg: job for leg, job in jobs.items() if leg in legs and job["status"] == "completed"}
    for attempt in range(run["run_attempt"] - 1, 0, -1):
        missing = legs - executions.keys()
        if not missing:
            break
        executions.update({leg: job for leg, job in attempt_jobs(repo, run, attempt).items()
                           if leg in missing and job["status"] == "completed"})
    return executions


def nightly_evidence(repo, run, need_green, needs_previous):
    previous, previous_jobs, last_green = None, {}, {}
    if need_green or needs_previous:
        try:
            for candidate in nightly_history(repo, run):
                complete = candidate["status"] == "completed"
                clean_candidate = complete and candidate["conclusion"] != "cancelled"
                missing = need_green - last_green.keys()
                jobs = (attempt_jobs(repo, candidate, candidate["run_attempt"])
                        if complete and (missing or (previous is None and clean_candidate)) else {})
                if previous is None:
                    # The consecutive-clean rule uses only the actual latest attempt.
                    previous, previous_jobs = candidate, jobs if clean_candidate else {}
                if complete and missing:
                    for leg, job in last_executions(repo, candidate, jobs, missing).items():
                        if completed_green(job):
                            last_green[leg] = (candidate, job)
                if not (need_green - last_green.keys()):
                    break
        except (subprocess.CalledProcessError, subprocess.TimeoutExpired, json.JSONDecodeError) as exc:
            print(f"Could not read product nightly history: {exc}", file=sys.stderr)
            return previous, previous_jobs, last_green, True
    return previous, previous_jobs, last_green, False


def issue_event(kind, run):
    return f"<!-- galaxy-nightly-{kind}:{run['run_number']}:{run['run_attempt']} -->"


def nightly_events(repo, issue):
    number = issue["number"]
    bodies = [issue["body"]]
    author = (issue.get("user") or {}).get("id")
    for comment in pages(repo, f"issues/{number}/comments?per_page=100"):
        if author is not None and (comment.get("user") or {}).get("id") == author:
            bodies.append(comment["body"])
    return {(match[1], int(match[2]), int(match[3])) for body in bodies for line in body.splitlines()[:2]
            if (match := NIGHTLY_EVENT.fullmatch(line))}


def nightly_artifact_tests(repo, run, leg, job):
    if not any(step["name"] == TRX_UPLOAD and completed_green(step)
               for step in job.get("steps", [])):
        return set()
    path = f"actions/runs/{run['id']}/artifacts?name=trx-{leg}&per_page=100"
    try:
        artifacts = list(pages(repo, path, "artifacts"))
        active = [artifact for artifact in artifacts if not artifact["expired"]]
        if len(active) == 1:
            data = gh(repo, f"actions/artifacts/{active[0]['id']}/zip", "--allow-escape-sequences", binary=True)
            return set(trx_failures(data))
    except (subprocess.CalledProcessError, subprocess.TimeoutExpired, ET.ParseError, zipfile.BadZipFile) as exc:
        print(f"Could not read TRX for {leg}: {exc}", file=sys.stderr)
    return set()


def nightly_plan(repo, run, ref):
    if not may_file(run, ref) or run.get("conclusion") == "cancelled":
        return "Not an active product nightly on main.", []

    workflow = run["workflow_id"]
    run_number, attempt = run["run_number"], run["run_attempt"]
    sha, url = run["head_sha"], run["html_url"]
    base = url.partition("/actions/runs/")[0]
    current_jobs = jobs = attempt_jobs(repo, run, attempt)
    # A reporter-only replay retries writes for the original product attempt.
    # Keep its failure identity without treating old greens as new evidence.
    while not jobs and attempt > 1:
        attempt -= 1
        jobs = attempt_jobs(repo, run, attempt)
    product_run = {**run, "run_attempt": attempt}
    issues = {}
    for issue in pages(repo, f"issues?state=all&labels={LABEL}&per_page=100"):
        first_line = (issue.get("body") or "").partition("\n")[0]
        marker = NIGHTLY_ISSUE.fullmatch(first_line)
        if "pull_request" not in issue and marker and int(marker[1]) == workflow:
            issues.setdefault((marker[2], marker[3]), issue)

    failures = []
    for leg, job in product_failures(jobs):
        try:
            log = gh(repo, f"actions/jobs/{job['id']}/logs", "--allow-escape-sequences")
        except (subprocess.CalledProcessError, subprocess.TimeoutExpired) as exc:
            print(f"Could not read log for {leg}: {exc}", file=sys.stderr)
            log = ""
        tests = nightly_artifact_tests(repo, run, leg, job) if RID_JOB.fullmatch(
            job["name"].removeprefix(PRODUCT_PREFIX)) else set()
        for kind, identifier in job_failures(job, log, tests):
            key = (nightly_key(workflow, leg, "leg", ""), nightly_key(workflow, leg, kind, identifier))
            failures.append((leg, job, kind, identifier, key, job_error(job, log)[0]))

    need_green = {leg for leg, _, _, _, key, _ in failures if key not in issues}
    green_legs = {nightly_key(workflow, leg, "leg", ""): leg for leg, job in current_jobs.items()
                  if completed_green(job)}
    recovery = [(issue, green_legs[leg]) for (leg, _), issue in issues.items()
                if issue["state"] == "open" and leg in green_legs]
    flaky_issues = {issue["number"] for issue, _ in recovery
                    if any(label["name"] == "flaky" for label in issue["labels"])}
    previous, previous_jobs, last_green, history_unavailable = nightly_evidence(
        repo, run, need_green, bool(flaky_issues))

    writes = []
    for leg, job, kind, identifier, key, error in failures:
        job_url = job["html_url"]
        number = failed_step(job).get("number")
        log_url = f"{job_url}#step:{number}:1" if number else job_url
        details = (f"Workflow: {run['name']}\n\nLeg: {leg}\n\n"
                   f"[Run attempt {attempt}]({url}/attempts/{attempt}) · [Job]({job_url}) · [Logs]({log_url})\n\n"
                   f"Failed {kind}:\n\n    {identifier[:500]}\n\nDiagnostic:\n\n    {error}")
        if issue := issues.get(key):
            events = nightly_events(repo, issue)
            if ("bad", run_number, attempt) in events or any(
                (n, a) > (run_number, attempt) for _, n, a in events
            ):
                continue
            number = issue["number"]
            if issue["state"] == "closed":
                writes.append((f"issues/{number}", {"state": "open"}))
            writes.append((f"issues/{number}/comments",
                           {"body": f"{issue_event('bad', product_run)}\nStill failing at `{sha}`.\n\n{details}"}))
        else:
            green = last_green.get(leg)
            if green:
                good_sha = green[0]["head_sha"]
                baseline = (f"[`{good_sha}`]({green[1]['html_url']}) · "
                            f"[Compare]({base}/compare/{good_sha}...{sha})")
            elif history_unavailable:
                baseline = "Unavailable (could not read nightly history)."
            else:
                baseline = "No earlier successful attempt of this leg found."
            writes.append(("issues", {
                "title": f"{run['name']}: {leg} failed"[:240],
                "labels": [LABEL, "bug", "P0"],
                "body": (f"<!-- galaxy-nightly:{workflow}:{key[0]}:{key[1]} -->\n"
                         f"{issue_event('bad', product_run)}\n\n"
                         f"First bad SHA: `{sha}`\n\nLast green SHA: {baseline}\n\n{details}"),
            }))

    for issue, leg in recovery:
        events = nightly_events(repo, issue)
        last_bad = max((n for kind, n, _ in events if kind == "bad"), default=run_number)
        if last_bad >= run_number:
            continue
        if issue["number"] in flaky_issues and not (
            previous and previous["run_number"] > last_bad and completed_green(previous_jobs.get(leg))
        ):
            continue
        number = issue["number"]
        if ("clean", run_number, attempt) not in events:
            writes.append((f"issues/{number}/comments", {
                "body": (f"{issue_event('clean', run)}\n"
                         f"Closing after {leg} passed at `{sha}` in the [completed job]({current_jobs[leg]['html_url']})."),
            }))
        writes.append((f"issues/{number}", {"state": "closed", "state_reason": "completed"}))
    return f"Product nightly: {len(failures)} failure fingerprint(s); {len(writes)} issue update(s).", writes


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--fixture", type=Path)
    parser.add_argument("--dry-run", action="store_true")
    parser.add_argument("--product-nightly", action="store_true")
    parser.add_argument("--ref", default=os.environ.get("GITHUB_REF", ""))
    parser.add_argument("--summary", type=Path, default=os.environ.get("GITHUB_STEP_SUMMARY"))
    args = parser.parse_args()
    if args.fixture and (not args.dry_run or args.product_nightly):
        parser.error("--fixture requires --dry-run and cannot be used with --product-nightly")

    repo = os.environ.get("GITHUB_REPOSITORY")
    if args.fixture:
        data = json.loads(args.fixture.read_text())
        summary, writes = plan(
            data["run"], data["jobs"], data.get("logs", {}), data.get("previous_jobs", []),
            data.get("issues", []), args.ref,
        )
    elif args.product_nightly:
        run = json.loads(gh(repo, f"actions/runs/{os.environ['GITHUB_RUN_ID']}"))
        summary, writes = nightly_plan(repo, run, args.ref)
    else:
        run_id = os.environ["GITHUB_RUN_ID"]
        summary, writes = plan(*collect(repo, run_id, args.ref), args.ref)
    if args.summary:
        with args.summary.open("a") as output:
            print(summary, file=output)
    else:
        print(summary)
    if args.dry_run:
        print(json.dumps(writes, indent=2))
        return 0

    failed = False
    for path, payload in writes:
        try:
            gh(repo, path, payload=payload, method="PATCH" if "state" in payload else "POST")
        except (subprocess.CalledProcessError, subprocess.TimeoutExpired) as exc:
            failed = True
            print(f"Could not report {path}: {getattr(exc, 'stderr', None) or exc}", file=sys.stderr)
            if args.product_nightly:
                break
    return int(failed)


if __name__ == "__main__":
    sys.exit(main())
