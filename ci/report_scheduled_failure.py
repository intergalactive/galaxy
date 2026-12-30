#!/usr/bin/env python3
"""Report red Actions jobs. --fixture PATH --dry-run exercises the same logic offline."""

import argparse
import base64
from collections import Counter
import hashlib
import io
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time
import xml.etree.ElementTree as ET
import zipfile

from checkpoint_p02 import RIDS


LABEL = "scheduled-failure"
BODY_BYTES = 64_000
PLAN_CHUNK = 48_000
INLINE_PLAN = 24_000
RED = {"failure", "timed_out", "startup_failure", "action_required"}
TIMEOUT = re.compile(r"The job has exceeded the maximum execution time "
                     r"(?:(?P<queue>while awaiting a runner for)|of) (?:\d+(?:\.\d+)?[hms])+\.")
REPORT_NAMES = {"Report product nightly", "Report scheduled failures"}
REPORTABLE_WORKFLOWS = {
    ".github/workflows/nightly-ci.yml",
    ".github/workflows/bench.yml",
    ".github/workflows/toolchain-checks.yml",
}
LOG_PREFIX = re.compile(r"^\d{4}-\d\d-\d\dT\S+\s+")
ANSI = re.compile(r"\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\))")
ERROR = re.compile(r"##\[error\]|(?:^|[\s\[])(?:error|fail(?:ed|ure|ing|s)?|exception)\b", re.I)
TOOL_DIAGNOSTIC = re.compile(r"^galaxy-[a-z0-9]+(?:-[a-z0-9]+)*:\s*(\S.*)", re.I)
SUMMARY_FIELD = r"""[a-z][\w-]*=(?:'[^']*'|"[^"]*"|[^,\s]+)"""
TOOL_SUMMARY = re.compile(rf"{SUMMARY_FIELD}(?:,\s*{SUMMARY_FIELD})+\.?", re.I)
LOG_NOISE = re.compile(r"^(?:error:\s*)?(?:Process completed with exit code -?\d+\b|"
                       r"dotnet-install(?:\.sh)?:|(?:download\s+)?progress:|##\[(?:group|endgroup|debug)\])", re.I)
MSBUILD_SUMMARY = re.compile(r"\d+\s+(?:Warning|Error)\(s\)|Build (?:succeeded|FAILED)\.?|Time Elapsed\b.*", re.I)
PASSED_TEST_SUMMARY = re.compile(r"Passed!\s*-\s*Failed:\s*0+\s*,.*")
VOLATILE_NUMBER = re.compile(r"(?<![\w])\d+(?:[.,]\d+)*(?![\w])")


def job_error(job, log):
    lines = [LOG_PREFIX.sub("", line).strip() for line in ANSI.sub("", log).splitlines()]
    tool_errors, errors, tool_messages = [], [], []
    for line in lines:
        text = line.removeprefix("##[error]").strip()
        if not text or LOG_NOISE.match(text) or MSBUILD_SUMMARY.fullmatch(text) \
                or PASSED_TEST_SUMMARY.fullmatch(text):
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
    if job["conclusion"] == "timed_out":
        first = job.get("timeout_diagnostic") or "Job exceeded its execution time limit"
    elif not first:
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


def scheduled_event(run, job):
    if run.get("id") and run.get("run_attempt"):
        return f"<!-- galaxy-sched-attempt:{run['id']}:{run['run_attempt']}:{job.get('id', 'workflow')} -->\n"
    return ""


def reportable_job(run, job):
    return job["name"] not in REPORT_NAMES and reportable_failure(run, job)


def reportable_failure(run, job):
    return (job["conclusion"] in RED
            and (run.get("conclusion") != "cancelled" or job["conclusion"] == "timed_out"))


def scheduled_marker(run, job, first):
    identity = first
    if job["conclusion"] == "timed_out":
        identity = ("Job exceeded its runner queue limit" if job.get("queue_timeout")
                    else "Job exceeded its execution time limit")
    return f"<!-- galaxy-sched-fp:{fingerprint(run['name'], job['name'], identity)} -->"


def recorded_attempt(issue, event):
    return (event and "pull_request" not in issue and
            (event.strip() in (issue.get("body") or "").splitlines()
             or event.strip() in issue.get("recorded_events", ())))


def plan(run, jobs, logs, previous_jobs, issues, ref):
    if run.get("conclusion") == "cancelled" and not any(reportable_job(run, job) for job in jobs):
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
        if not reportable_job(run, job):
            continue
        name = job["name"]
        first, tail = job_error(job, logs.get(str(job.get("id")), ""))
        summary += [f"- {name}: {job['conclusion']}", f"\n    {first}\n"]
        if not may_file(run, ref):
            continue
        event = scheduled_event(run, job)
        if any(recorded_attempt(issue, event) for issue in issues):
            continue
        marker = scheduled_marker(run, job, first)
        if marker in seen:
            continue
        seen.add(marker)
        issue = next((issue for issue in issues if "pull_request" not in issue and issue.get("state", "open") == "open"
                      and marker in (issue.get("body") or "")), None)
        details = f"Workflow: {run['name']}\n\nJob: {name}\n\nRun: {run['html_url']}"
        if issue:
            writes.append((f"issues/{issue['number']}/comments", {"body": f"{event}Still failing.\n\n{details}"}))
        else:
            log_block = "\n".join(f"    {line}" for line in (tail or "(log unavailable)").splitlines())
            status = "timed out awaiting a runner" if job.get("queue_timeout") else "failed"
            title = f"{run['name']}: {name} {status}"
            alias = normalized_job_name(name)
            # Different reusable callers can have the same child job name.
            alias_result = previous_aliases.get(alias) if current_counts[alias] == 1 else None
            previous_result = previous_results.get(name, alias_result)
            writes.append(("issues", {
                "title": title[:240],
                "labels": [LABEL, "bug", "P0" if previous_result == "success" and not job.get("reporter_failure")
                           else "P1"],
                "body": f"{marker}\n{event}{details}\n\nFirst error:\n\n    {first}\n\nLog tail:\n\n{log_block}\n",
            }))
    if len(summary) == 2:
        summary.append("No red jobs.")
    if not may_file(run, ref):
        summary.append("Issues are filed only for scheduled or manually dispatched runs on main.")
    return "\n\n".join(summary), writes


def gh(repo, path, *args, payload=None, method="POST", binary=False, deadline=None):
    command = ["gh", "api", "--hostname", "github.com", f"repos/{repo}/{path}", *args]
    if payload is not None:
        command += ["--method", method, "--input", "-"]
    timeout = 60 if deadline is None else min(60, deadline - time.monotonic())
    if timeout <= 0:
        raise subprocess.TimeoutExpired(command, 0)
    return subprocess.run(command, input=json.dumps(payload) if payload is not None else None,
                          capture_output=True, text=not binary, check=True, timeout=timeout).stdout


def bounded_body(body):
    encoded = body.encode()
    if len(encoded) <= BODY_BYTES:
        return body
    suffix = "\n\nAdditional details omitted to fit the issue body limit."
    return encoded[:BODY_BYTES - len(suffix)].decode(errors="ignore") + suffix


def pages(repo, path, key=None, **request):
    for page in json.loads(gh(repo, path, "--paginate", "--slurp", **request)):
        yield from page[key] if key else page


def normalize_timeouts(repo, jobs, **request):
    """Only Actions' job-level check annotation can turn a cancellation red."""
    for job in jobs:
        if job["conclusion"] != "cancelled":
            yield job
            continue
        job_id = job["id"]
        expected = f"https://api.github.com/repos/{repo}/check-runs/{job_id}"
        if job.get("check_run_url") != expected:
            yield job
            continue
        # If evidence lookup fails, fail the reporter so the completion
        # watchdog can retry instead of treating an unknown cancellation as green.
        annotations = pages(repo, f"check-runs/{job_id}/annotations?per_page=100", **request)
        for annotation in annotations:
            message = (annotation.get("message") or "").removesuffix(".") + "."
            if (annotation.get("annotation_level") == "failure" and annotation.get("path") == ".github"
                    and annotation.get("start_line") == 1 and not annotation.get("title")
                    and (match := TIMEOUT.fullmatch(message))):
                yield {**job, "conclusion": "timed_out", "timeout_diagnostic": message,
                       "queue_timeout": match["queue"] is not None}
                break
        else:
            yield job


def load_scheduled_issues(repo, run, jobs):
    issues = list(pages(repo, f"issues?state=all&labels={LABEL}&per_page=100"))
    events = {event.strip(): job["name"] for job in jobs
              if (event := scheduled_event(run, job))
              and not any(recorded_attempt(issue, event) for issue in issues)}
    for issue in issues:
        body = issue.get("body") or ""
        author = (issue.get("user") or {}).get("id")
        if "pull_request" in issue or not body.startswith("<!-- galaxy-sched-fp:") or author is None:
            continue
        candidates = {event for event, name in events.items() if f"Workflow: {run['name']}\n\nJob: {name}\n\n" in body}
        if not candidates:
            continue
        recorded = issue.setdefault("recorded_events", set())
        for comment in pages(repo, f"issues/{issue['number']}/comments?per_page=100"):
            if (comment.get("user") or {}).get("id") != author:
                continue
            found = candidates.intersection((comment.get("body") or "").splitlines())
            recorded.update(found)
            for event in found:
                events.pop(event, None)
            candidates -= found
            if not candidates:
                break
    return issues


def collect(repo, run_id, ref, run=None, jobs=None, *, report_workflow_failure=False, normalized=False):
    run_path = f"actions/runs/{run_id}"
    if run is None:
        run = json.loads(gh(repo, run_path))
    if jobs is None:
        jobs = list(pages(repo, f"{run_path}/jobs?filter=latest&per_page=100", "jobs"))
    if may_file(run, ref) and not normalized:
        jobs = list(normalize_timeouts(repo, jobs))
    logs, previous_jobs, issues = {}, [], []
    if report_workflow_failure and not any(reportable_job(run, job) for job in jobs):
        reporter = next((job for job in jobs if job["name"] in REPORT_NAMES and reportable_failure(run, job)), None)
        if reporter:
            jobs = [*jobs, {**reporter, "name": "Scheduled failure reporter", "reporter_failure": True}]
        elif run.get("conclusion") in RED:
            jobs = [*jobs, {"name": "Unattributed workflow failure", "conclusion": "failure",
                            "steps": [{"name": "Unattributed workflow failure", "conclusion": "failure"}]}]
    red_jobs = [job for job in jobs if reportable_job(run, job)]
    if not red_jobs:
        return run, jobs, logs, previous_jobs, issues

    if may_file(run, ref):
        issues = load_scheduled_issues(repo, run, red_jobs)
        red_jobs = [job for job in red_jobs
                    if not any(recorded_attempt(issue, scheduled_event(run, job)) for issue in issues)]

    for job in red_jobs:
        if "id" in job:
            try:
                # Capture terminal control codes for sanitizing, never for display.
                logs[str(job["id"])] = gh(repo, f"actions/jobs/{job['id']}/logs", "--allow-escape-sequences")
            except (subprocess.CalledProcessError, subprocess.TimeoutExpired) as exc:
                print(f"Could not read log for {job['name']}: {exc}", file=sys.stderr)
    if any(not job.get("reporter_failure") for job in red_jobs) and may_file(run, ref):
        workflow = run["workflow_id"]
        previous = previous_scheduled_run(
            run, pages(repo, f"actions/workflows/{workflow}/runs?branch=main&event=schedule&status=completed&per_page=100",
                       "workflow_runs"),
        )
        if previous:
            previous_jobs = list(pages(repo, f"actions/runs/{previous['id']}/jobs?filter=latest&per_page=100", "jobs"))
    return run, jobs, logs, previous_jobs, issues


PRODUCT_PREFIX = "Full product CI / "
RID_JOB = re.compile(r"(?:Build and test [\w-]+ / )?([\w-]+-(?:x64|arm64)) \((?:native|cross-build-only)\)")
NIGHTLY_ISSUE = re.compile(r"<!-- galaxy-nightly:(\d+):([a-f0-9]{64}):([a-f0-9]{64}) -->")
NIGHTLY_EVENT = re.compile(r"<!-- galaxy-nightly-(bad|clean):(\d+):(\d+) -->")
NIGHTLY_ATTEMPT = re.compile(r"<!-- galaxy-nightly-attempt:(\d+):(\d+):(\d+|gate):([A-Za-z0-9+/=]+) -->")
NIGHTLY_ATTEMPT_REF = re.compile(r"<!-- galaxy-nightly-attempt-ref:(\d+):(\d+):(\d+|gate) -->")
NIGHTLY_OVERFLOW = re.compile(r"<!-- galaxy-nightly-overflow:(\d+):(\d+):(\d+|gate)(?::([a-f0-9]{64}))? -->")
NIGHTLY_CHUNK = re.compile(
    r"<!-- galaxy-nightly-plan:(\d+):(\d+):(\d+|gate):([a-f0-9]{64}):(\d+):(\d+):([A-Za-z0-9+/=]+) -->")
CONSOLE_ALIAS = re.compile(r"<!-- galaxy-nightly-console:([a-f0-9]{64}) -->")
LOG_TEST = re.compile(r"^\s*(?:##\[error\]\s*)?Failed\s+(\S.*?)\s+\[(?:<\s*)?(?:\d+[.,]?\d*\s*(?:ms|s|m|h)\s*)+\]\s*$")
LOG_METHOD = re.compile(r"[\w+`]+(?:\.[\w+`]+)+")


def product_leg(name):
    if not name.startswith(PRODUCT_PREFIX):
        return None
    name = name.removeprefix(PRODUCT_PREFIX)
    rid = RID_JOB.fullmatch(name)
    if rid:
        return rid[1] if rid[1] in RIDS else None
    return name


def failed_step(job):
    if job["conclusion"] == "timed_out":
        return next((step for step in job.get("steps", []) if step.get("conclusion") == "timed_out"
                     or step.get("conclusion") == "cancelled" and step.get("started_at")), {})
    return next((step for step in job.get("steps", []) if step.get("conclusion") in RED), {})


def nightly_key(workflow, leg, kind, identifier):
    raw = json.dumps([workflow, leg, kind, identifier])
    return hashlib.sha256(raw.encode()).hexdigest()


SPIKE_JOB = "Spike compile"
SPIKE_STEP = "Compile spike projects (compile only)"


def spike_issue_key(workflow):
    return (nightly_key(workflow, "linux-x64", "leg", ""),
            nightly_key(workflow, "linux-x64", "step", SPIKE_STEP))


def spike_compile_failed(leg, job):
    return leg in {SPIKE_JOB, "linux-x64"} and failed_step(job).get("name") == SPIKE_STEP


def matches_spike_identity(workflow, key, compile_failed):
    return (key == spike_issue_key(workflow)) == compile_failed


def spike_recovery_jobs(jobs):
    if SPIKE_JOB not in jobs and (linux := jobs.get("linux-x64")):
        for step in linux.get("steps", ()):
            if step["name"] == SPIKE_STEP and step["conclusion"] in RED | {"success"}:
                return {**jobs, SPIKE_JOB: {**linux, "conclusion": step["conclusion"]}}
    return jobs


def test_display(display, method="", test_id=""):
    display = ANSI.sub("", display).strip()
    if not display:
        return f"testId: {test_id}" if test_id else method
    name, separator, arguments = display.partition("(")
    if method and method.endswith(f".{name.rstrip()}"):
        name = method
    return name.rstrip() + separator + arguments


def trx_failures(archive, entries):
    for entry in entries:
        with archive.open(entry) as file:
            root = ET.parse(file).getroot()
        methods = {test.get("id"): method
                   for test in root.findall("./{*}TestDefinitions/{*}UnitTest")
                   if (method := test.find("./{*}TestMethod")) is not None}
        for result in root.findall("./{*}Results/{*}UnitTestResult"):
            if result.get("outcome") not in {"Failed", "Timeout", "Error"}:
                continue
            test_id = result.get("testId", "")
            method = methods.get(test_id)
            qualified = (f"{method.get('className')}.{method.get('name')}"
                         if method is not None and method.get("className") and method.get("name") else "")
            if not (qualified or test_id):
                continue
            display = test_display(result.get("testName", ""), qualified, test_id)
            # Only a qualified console name can be linked to a structured TRX case.
            alias = display if qualified and display.partition("(")[0] == qualified else ""
            identity = json.dumps([qualified, test_id])
            description = display if not qualified or alias else f"{display} ({qualified})"
            if test_id and description != f"testId: {test_id}":
                description += f" [testId: {test_id}]"
            yield identity, description, alias


def console_failed_tests(log):
    console = {test_display(match[1]) for line in ANSI.sub("", log).splitlines()
               if (match := LOG_TEST.fullmatch(LOG_PREFIX.sub("", line)))}
    return {name for name in console if LOG_METHOD.fullmatch(name.partition("(")[0])}


def job_failures(job, log, tests):
    if failed_step(job).get("name") == SPIKE_STEP and not job.get("queue_timeout"):
        return [("step", SPIKE_STEP, SPIKE_STEP, "")]
    if job["conclusion"] == "timed_out":
        if job.get("queue_timeout"):
            return [("runner-queue-timeout", "awaiting-runner", "Awaiting a runner", "")]
        step = failed_step(job).get("name", "Job time limit")
        return [("timeout", step, step, "")]
    if tests:
        return [("test", identity, display, alias) for identity, display, alias in sorted(tests)]
    if console := console_failed_tests(log):
        return [("console", name, name, name) for name in sorted(console)]
    step = failed_step(job).get("name", "Job setup")
    return [("step", step, step, "")]


def product_jobs(jobs):
    groups = {}
    for job in jobs:
        if (leg := product_leg(job["name"])) is not None:
            groups.setdefault(leg, []).append(job)
    return {leg: group[0] for leg, group in groups.items() if len(group) == 1}


def completed_green(job):
    return job is not None and job["status"] == "completed" and job["conclusion"] == "success"


def product_failures(run, jobs):
    for leg, job in jobs.items():
        if not reportable_job(run, job):
            continue
        yield leg, job


def missing_coverage_inputs(job, log):
    step = failed_step(job).get("name")
    if step == "Download all TRX artifacts":
        return "no artifacts found for workflow run" in log.lower()
    if step in {"Verify every OS-gated test executed on at least one leg",
                "Verify OS-gated tests for the selected families"}:
        errors = re.findall(r"\[ERROR\]\s*(.+)", ANSI.sub("", log))
        return bool(errors) and all(error.strip() in {
            "No .trx files were found.", "Input path does not exist: 'trx-results'.",
        } for error in errors)
    return False


def attempt_jobs(repo, run, attempt, *, normalize=True, legs=None):
    path = f"actions/runs/{run['id']}/attempts/{attempt}/jobs?per_page=100"
    jobs = product_jobs(pages(repo, path, "jobs"))
    if normalize:
        jobs = spike_recovery_jobs(normalize_product_jobs(repo, jobs))
    if legs is not None:
        jobs = {leg: job for leg, job in jobs.items() if leg in legs}
    return jobs


def normalize_product_jobs(repo, jobs):
    return dict(zip(jobs, normalize_timeouts(repo, jobs.values()), strict=True))


def nightly_history(repo, run, newer=False):
    path = f"actions/workflows/{run['workflow_id']}/runs?branch=main&per_page=50"
    for page in range(1, 21):
        candidates = json.loads(gh(repo, f"{path}&page={page}"))["workflow_runs"]
        for candidate in candidates:
            later = candidate["run_number"] > run["run_number"]
            if newer and not later:
                return
            if (later if newer else candidate["run_number"] < run["run_number"]) and may_file(
                candidate, "refs/heads/main"
            ):
                yield candidate
        if len(candidates) < 50:
            return


def last_executions(repo, run, jobs, legs, conclusions=None, attempts=None):
    def eligible(job):
        return job["status"] == "completed" and (conclusions is None or job["conclusion"] in conclusions)

    executions = {leg: job for leg, job in jobs.items() if leg in legs and eligible(job)}
    if attempts is not None:
        attempts.update(dict.fromkeys(executions, run["run_attempt"]))
    for attempt in range(run["run_attempt"] - 1, 0, -1):
        missing = legs - executions.keys()
        if not missing:
            break
        found = {leg: job for leg, job in attempt_jobs(repo, run, attempt, legs=missing).items() if eligible(job)}
        executions.update(found)
        if attempts is not None:
            attempts.update(dict.fromkeys(found, attempt))
    return executions


def nightly_evidence(repo, run, need_green, flaky_legs):
    previous, previous_jobs, last_green = None, {}, {}
    if need_green or flaky_legs:
        try:
            for candidate in nightly_history(repo, run):
                complete = candidate["status"] == "completed"
                clean_candidate = complete and candidate["conclusion"] != "cancelled"
                missing = need_green - last_green.keys()
                jobs = (attempt_jobs(repo, candidate, candidate["run_attempt"], legs=missing | flaky_legs)
                        if complete and (missing or (previous is None and clean_candidate)) else {})
                if previous is None:
                    # The consecutive-clean rule uses only the actual latest attempt.
                    previous = candidate
                    if clean_candidate:
                        green = {leg for leg in flaky_legs if completed_green(jobs.get(leg))}
                        red = last_executions(repo, candidate, jobs, green, conclusions=RED)
                        previous_jobs = {leg: jobs[leg] for leg in green - red.keys()}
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


def newer_evidence(repo, run, source_jobs, legs, flaky_legs, closing):
    single, double, next_greens = {}, {}, {}
    pending = set(legs)
    eligible = set(closing)
    try:
        for candidate in nightly_history(repo, run, newer=True):
            jobs = (attempt_jobs(repo, candidate, candidate["run_attempt"], legs=pending | eligible)
                    if candidate["status"] in {"completed", "in_progress"} else {})
            # A red attempt rules out recovery in that run or any older run.
            observed_red = last_executions(repo, candidate, jobs, pending | eligible, conclusions=RED)
            pending -= observed_red.keys()
            eligible -= observed_red.keys()
            clean = candidate["status"] == "completed" and candidate["conclusion"] != "cancelled"
            # Flaky closure keeps the consecutive-run rule on each run's actual latest attempt.
            greens = ({leg: (candidate, jobs[leg]) for leg in pending if completed_green(jobs.get(leg))}
                      if clean else {})
            if clean:
                # A partial rerun leaves a leg's latest execution in an earlier attempt.
                attempts = {}
                latest = last_executions(repo, candidate, jobs, pending, attempts=attempts)
                for leg, job in latest.items():
                    if completed_green(job):
                        single.setdefault(leg, (candidate["run_number"], {**candidate, "run_attempt": attempts[leg]},
                                                job))
            for leg, evidence in greens.items():
                if leg in next_greens:
                    double.setdefault(leg, (candidate["run_number"], *next_greens[leg]))
            pending -= (single.keys() - flaky_legs) | double.keys()
            if not pending and not eligible:
                break
            next_greens = greens
        # A rerun of the failing run is not recovery in a newer run.
        eligible -= last_executions(repo, run, source_jobs, eligible, conclusions=RED).keys()
    except (subprocess.CalledProcessError, subprocess.TimeoutExpired, json.JSONDecodeError) as exc:
        print(f"Could not check newer product nightly recovery: {exc}", file=sys.stderr)
        return {}, {}, set()
    return single, double, eligible


def issue_event(kind, run):
    return f"<!-- galaxy-nightly-{kind}:{run['run_number']}:{run['run_attempt']} -->"


def clean_comment(run, leg, job):
    return {"body": (f"{issue_event('clean', run)}\n"
                     f"Closing after {leg} passed at `{run['head_sha']}` "
                     f"in the [completed job]({job['html_url']}).")}


def reporter_bodies(repo, issue, **request):
    yield issue["body"]
    author = (issue.get("user") or {}).get("id")
    for comment in pages(repo, f"issues/{issue['number']}/comments?per_page=100", **request):
        if author is not None and (comment.get("user") or {}).get("id") == author:
            yield comment["body"]


def nightly_issue_history(repo, issue, identity=None):
    events, scoped, matching = set(), set(), set()
    encoded, overflow, comments, chunks = None, None, set(), {}
    for body in reporter_bodies(repo, issue):
        event, receipt = None, None
        for line in body.splitlines()[:5]:
            if match := NIGHTLY_EVENT.fullmatch(line):
                found = (match[1], int(match[2]), int(match[3]))
                events.add(found)
                if found[0] == "bad":
                    event = found
            elif match := NIGHTLY_ATTEMPT.fullmatch(line):
                receipt = match.groups()[:3]
                if receipt == identity:
                    encoded = match[4]
            elif match := NIGHTLY_OVERFLOW.fullmatch(line):
                receipt = match.groups()[:3]
                if receipt == identity:
                    overflow = match[4] or ""
            elif match := NIGHTLY_ATTEMPT_REF.fullmatch(line):
                receipt = match.groups()
            elif (match := NIGHTLY_CHUNK.fullmatch(line)) and match.groups()[:3] == identity:
                index, total = int(match[5]), int(match[6])
                if 1 <= index <= total:
                    comments.add(body)
                    chunks.setdefault((match[4], total), {})[index] = match[7]
        if event is not None and receipt is not None:
            scoped.add(event)
            if receipt == identity:
                matching.add(event)
    if overflow is not None:
        encoded = None
        for (digest, total), parts in chunks.items():
            if (not overflow or digest == overflow) and len(parts) == total:
                candidate = "".join(parts[index] for index in range(1, total + 1))
                if hashlib.sha256(candidate.encode()).hexdigest() == digest:
                    encoded = candidate
                    break
    recorded = json.loads(base64.b64decode(encoded, validate=True)) if encoded else None
    if recorded is not None and (not isinstance(recorded, list) or not recorded or any(
            not isinstance(item, list) or len(item) != 4
            or not all(isinstance(value, str) for value in item)
            or not re.fullmatch(r"[a-f0-9]{64}", item[0]) for item in recorded)):
        raise ValueError(f"Invalid nightly failure identities on issue {number}")
    return events, events - scoped, matching, recorded, overflow, comments


def plan_comments(identity, encoded):
    digest = hashlib.sha256(encoded.encode()).hexdigest()
    parts = [encoded[i:i + PLAN_CHUNK] for i in range(0, len(encoded), PLAN_CHUNK)]
    return [f"<!-- galaxy-nightly-plan:{identity}:{digest}:{i}:{len(parts)}:{part} -->\n"
            f"Retry plan for run, attempt and job `{identity}` ({i}/{len(parts)})."
            for i, part in enumerate(parts, 1)]


def product_trx_evidence(repo, run, leg, job, **request):
    path = f"actions/runs/{run['id']}/artifacts?name=trx-{leg}&per_page=100"
    try:
        artifacts = list(pages(repo, path, "artifacts", **request))
        # A partial rerun can leave an older upload under the same run and RID.
        relevant = [artifact for artifact in artifacts if not (
            artifact.get("created_at") and job.get("started_at") and artifact["created_at"] < job["started_at"]
        )]
        if not relevant:
            return False, set()
        active = [artifact for artifact in relevant if not artifact["expired"]]
        if len(active) == 1:
            data = gh(repo, f"actions/artifacts/{active[0]['id']}/zip", "--allow-escape-sequences",
                      binary=True, **request)
            with zipfile.ZipFile(io.BytesIO(data)) as archive:
                entries = [entry for entry in archive.infolist() if entry.filename.endswith(".trx")]
                return bool(entries), set(trx_failures(archive, entries))
    except (subprocess.CalledProcessError, subprocess.TimeoutExpired, ET.ParseError, zipfile.BadZipFile) as exc:
        print(f"Could not read TRX for {leg}: {exc}", file=sys.stderr)
    return None, set()


def latest_product_attempt(repo, run, initial_jobs=None):
    attempt = run["run_attempt"]
    jobs = (attempt_jobs(repo, run, attempt, normalize=False)
            if initial_jobs is None else product_jobs(initial_jobs))
    # A reporter-only replay retries writes for the original product attempt.
    # Keep its failure identity without treating old greens as new evidence.
    while not jobs and attempt > 1:
        attempt -= 1
        jobs = attempt_jobs(repo, run, attempt, normalize=False)
    return attempt, jobs


def nightly_plan(repo, run, ref, product_result=None, product_attempt=None):
    if not may_file(run, ref):
        return "Not an active product nightly on main.", [], False

    if product_result == "cancelled":
        run = {**run, "conclusion": "cancelled"}
    workflow = run["workflow_id"]
    run_number = run["run_number"]
    sha, url = run["head_sha"], run["html_url"]
    base = url.partition("/actions/runs/")[0]
    attempt, jobs = product_attempt if product_attempt is not None else latest_product_attempt(repo, run)
    jobs = normalize_product_jobs(repo, jobs)
    cancelled = run.get("conclusion") == "cancelled"
    if cancelled and not any(reportable_job(run, job) for job in jobs.values()):
        return "Run cancelled without a proven product timeout; no issues filed.", [], False
    product_run = {**run, "run_attempt": attempt}
    replay = attempt != run["run_attempt"]
    issues, aliases, by_leg = {}, {}, {}
    for issue in pages(repo, f"issues?state=all&labels={LABEL}&per_page=100"):
        first_line, *metadata = (issue.get("body") or "").split("\n", 3)
        marker = NIGHTLY_ISSUE.fullmatch(first_line)
        if "pull_request" not in issue and marker and int(marker[1]) == workflow:
            key = (marker[2], marker[3])
            if key not in issues:
                issues[key] = issue
                by_leg.setdefault(marker[2], []).append(key)
            if len(metadata) >= 2 and (alias := CONSOLE_ALIAS.fullmatch(metadata[1])):
                aliases.setdefault((marker[2], alias[1]), set()).add(key)

    events_by_key, identities, snapshots, overflow_receipts, overflow_plans = {}, {}, {}, {}, {}
    recorded_keys = set()
    bad_event = ("bad", run_number, attempt)

    def recorded_plan(leg, job):
        moved = spike_compile_failed(leg, job)
        leg_key = spike_issue_key(workflow)[0] if moved else nightly_key(workflow, leg, "leg", "")
        identity = (str(run["id"]), str(attempt), str(job.get("id", "gate")))
        identities[leg] = identity
        snapshot, legacy = None, []
        for key in by_leg.get(leg_key, ()):
            if not matches_spike_identity(workflow, key, moved):
                continue
            events, legacy_events, matching, persisted, overflow, comments = nightly_issue_history(
                repo, issues[key], identity)
            events_by_key[key] = events
            if bad_event in legacy_events or bad_event in matching:
                recorded_keys.add(key)
            if overflow is not None:
                overflow_receipts[leg] = (issues[key]["number"], overflow, comments)
            if persisted is not None:
                if snapshot is not None and snapshot != persisted:
                    raise ValueError(f"Conflicting nightly failure plans for {identity}")
                snapshot = persisted
            elif bad_event in legacy_events:
                legacy.append([key[1], "step", failed_step(job).get("name", "Job setup"), ""])
        return snapshot or legacy

    def read_log(leg, job):
        try:
            return gh(repo, f"actions/jobs/{job['id']}/logs", "--allow-escape-sequences")
        except (subprocess.CalledProcessError, subprocess.TimeoutExpired) as exc:
            print(f"Could not read log for {leg}: {exc}", file=sys.stderr)
            return ""

    sources, missing_trx = {}, False
    for leg, job in product_failures(run, jobs):
        if leg == "gate":
            continue
        persisted = recorded_plan(leg, job)
        log = "" if persisted else read_log(leg, job)
        tests = set()
        if job["conclusion"] != "timed_out" and RID_JOB.fullmatch(job["name"].removeprefix(PRODUCT_PREFIX)):
            has_trx, tests = product_trx_evidence(repo, run, leg, job)
            missing_trx |= has_trx is False
        sources[leg] = (job, log, tests, persisted)

    # Suppress the aggregate gate only after finding a reportable cause.
    # A skipped or manually cancelled dependency is not such a cause.
    gate = jobs.get("gate")
    if not sources and not cancelled:
        if gate and reportable_job(run, gate):
            persisted = recorded_plan("gate", gate)
            sources["gate"] = (gate, "" if persisted else read_log("gate", gate), set(), persisted)
        elif not completed_green(gate) and (product_result == "failure" or run.get("conclusion") in RED):
            fallback = {
                "name": f"{PRODUCT_PREFIX}gate", "conclusion": "failure", "html_url": f"{url}/attempts/{attempt}",
                "steps": [{"name": "Unattributed product failure", "conclusion": "failure"}],
            }
            sources["gate"] = (fallback, "Product nightly is red but no attributable product job failure was found.",
                               set(), recorded_plan("gate", fallback))
    elif gate and gate["conclusion"] == "timed_out":
        sources["gate"] = (gate, "", set(), recorded_plan("gate", gate))

    failures, unresolved = {}, []
    for leg, (job, log, tests, persisted) in sources.items():
        if not persisted and leg == "OS coverage" and missing_trx and missing_coverage_inputs(job, log):
            continue
        moved = spike_compile_failed(leg, job)
        issue_leg, moved_key = spike_issue_key(workflow)
        leg_key = issue_leg if moved else nightly_key(workflow, leg, "leg", "")
        selected = {}
        for kind, identifier, display, alias in (() if persisted else job_failures(job, log, tests)):
            alias_key = nightly_key(workflow, leg, "console", alias) if alias else ""
            matches = ([key for key in aliases.get((leg_key, alias_key), ())
                        if matches_spike_identity(workflow, key, False)] if kind == "console" else ())
            key = (leg_key, nightly_key(workflow, leg, kind, identifier))
            # A test first filed from console output alone keeps its console fingerprint.
            if kind == "test" and alias_key and key not in issues and (leg_key, alias_key) in issues:
                key = (leg_key, alias_key)
            if len(matches) == 1:
                key = next(iter(matches))
            elif len(matches) > 1:
                kind = "step"
                display = failed_step(job).get("name", "Job setup")
                key = (leg_key, nightly_key(workflow, leg, kind, display))
            if moved:
                key = (issue_leg, moved_key)
            selected.setdefault(key[1], [key[1], kind, display[:500], alias_key])
        selected = persisted or list(selected.values())
        marker = base64.b64encode(json.dumps(selected, ensure_ascii=False, separators=(",", ":")).encode()).decode()
        identity = ":".join(identities[leg])
        if leg in overflow_receipts or len(marker) > INLINE_PLAN:
            digest = hashlib.sha256(marker.encode()).hexdigest()
            snapshots[leg] = f"<!-- galaxy-nightly-overflow:{identity}:{digest} -->"
            if not persisted:
                parts = plan_comments(identity, marker)
                if leg in overflow_receipts:
                    _, expected, stored = overflow_receipts[leg]
                    if len(marker) <= INLINE_PLAN or (expected and digest != expected) or (
                            not expected and (not stored or not stored <= set(parts))):
                        unresolved.append(f"Could not restore checksum-valid nightly retry plan for {identity} ({leg}).")
                        continue
                overflow_plans[leg] = parts
            selected = [[nightly_key(workflow, leg, "job", "oversized-report"), "job",
                         f"Multiple failures on this job. {len(selected)} individual failure details omitted; "
                         "see the retry plan in this issue.", ""]]
        elif not persisted:
            snapshots[leg] = f"<!-- galaxy-nightly-attempt:{identity}:{marker} -->"
        error = job_error(job, log)[0]
        for fingerprint_key, kind, display, alias_key in selected:
            failures[(leg_key, fingerprint_key)] = (SPIKE_JOB if moved else leg, leg, job, kind, display,
                                                    alias_key, error)

    jobs = spike_recovery_jobs(jobs)
    need_green = {failure[0] for key, failure in failures.items() if key not in issues}
    green_legs = {nightly_key(workflow, leg, "leg", ""): leg for leg, job in jobs.items()
                  if not cancelled and completed_green(job)}
    recovery = []
    for key, issue in issues.items():
        leg = SPIKE_JOB if key == spike_issue_key(workflow) else green_legs.get(key[0])
        if cancelled or issue["state"] != "open" or not completed_green(jobs.get(leg)):
            continue
        events, *_ = nightly_issue_history(repo, issue)
        recorded = ("clean", run_number, attempt) in events
        last_bad = max((n for kind, n, _ in events if kind == "bad"), default=run_number)
        # A reporter-only replay can finish a write, not contribute fresh recovery.
        if last_bad < run_number and (recorded or not replay):
            recovery.append((issue, leg, last_bad, recorded))
    flaky_legs = {leg for issue, leg, _, recorded in recovery if not recorded and issue_is_flaky(issue)}
    previous, previous_jobs, last_green, history_unavailable = nightly_evidence(
        repo, run, need_green, flaky_legs)
    single, double, eligible = {}, {}, set()
    if not cancelled and (failures or recovery):
        flaky_failures = {failure[0] for key, failure in failures.items() if issue_is_flaky(issues.get(key))}
        single, double, eligible = newer_evidence(
            repo, product_run, jobs, {failure[0] for failure in failures.values()}, flaky_failures,
            {leg for _, leg, _, _ in recovery},
        )

    writes, retry_storage = [], []

    def receipt(leg):
        identity = ":".join(identities[leg])
        line = snapshots.pop(leg, f"<!-- galaxy-nightly-attempt-ref:{identity} -->")
        return f"{line}\n"

    def attach_plan(leg, payload):
        if leg in overflow_plans and leg not in overflow_receipts:
            payload["_nightly_plan"] = overflow_plans[leg]
        return payload

    for leg, (number, _, existing_parts) in overflow_receipts.items():
        retry_storage.extend((f"issues/{number}/comments", {"body": part})
                             for part in overflow_plans.get(leg, ()) if part not in existing_parts)

    for key, (leg, source_leg, job, kind, display, alias_key, error) in failures.items():
        job_url = job["html_url"]
        number = failed_step(job).get("number")
        log_url = f"{job_url}#step:{number}:1" if number else job_url
        details = (f"Workflow: {run['name']}\n\nLeg: {leg}\n\n"
                   f"[Run attempt {attempt}]({url}/attempts/{attempt}) · [Job]({job_url}) · [Logs]({log_url})\n\n"
                   f"Failed {'test' if kind == 'console' else kind}:\n\n"
                   f"    {display[:500]}\n\nDiagnostic:\n\n    {error}")
        issue = issues.get(key)
        events = events_by_key.get(key, set())
        recorded = key in recorded_keys
        later = any((n, a) > (run_number, attempt) for _, n, a in events)
        last_bad = max((n for kind, n, _ in events if kind == "bad"), default=run_number)
        proved = (double if issue_is_flaky(issue) else single).get(leg)
        recovered = proved is not None and proved[0] > max(last_bad, run_number)
        if recovered:
            clean_run, clean_job = proved[1:]
            details += f"\n\nRecovered in [run {clean_run['run_number']}]({clean_job['html_url']})."
        if issue:
            # Only an already-recorded attempt is skipped; an older unrecorded one is appended as history.
            if not replay and recorded and not (recovered and issue["state"] == "open"):
                continue
            number = issue["number"]
            if not (recorded or later or recovered) and issue["state"] == "closed":
                writes.append((f"issues/{number}", {"state": "open"}))
            if not recorded:
                status = "Recorded historical failure" if later or recovered else "Still failing"
                writes.append((f"issues/{number}/comments", attach_plan(source_leg, {
                    "body": bounded_body(f"{issue_event('bad', product_run)}\n{receipt(source_leg)}"
                                         f"{status} at `{sha}`.\n\n{details}")})))
            if recovered:
                clean = ("clean", clean_run["run_number"], clean_run["run_attempt"])
                if clean not in events:
                    writes.append((f"issues/{number}/comments", clean_comment(clean_run, leg, clean_job)))
                if issue["state"] == "open":
                    writes.append((f"issues/{number}", {"state": "closed", "state_reason": "completed"}))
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
            alias_marker = f"\n<!-- galaxy-nightly-console:{alias_key} -->" if kind == "test" and alias_key else ""
            clean_marker = f"\n{issue_event('clean', clean_run)}" if recovered else ""
            writes.append(("issues", attach_plan(source_leg, {
                "title": f"{run['name']}: {leg} failed"[:240],
                "labels": [LABEL, "bug", "P0"],
                "body": bounded_body(f"<!-- galaxy-nightly:{workflow}:{key[0]}:{key[1]} -->\n"
                                     f"{issue_event('bad', product_run)}{alias_marker}{clean_marker}\n{receipt(source_leg)}\n"
                                     f"First bad SHA: `{sha}`\n\nLast green SHA: {baseline}\n\n{details}"),
                **({"_close_on_create": True} if recovered else {}),
            })))

    for issue, leg, last_bad, recorded in recovery:
        if leg not in eligible:
            continue
        if not recorded and issue_is_flaky(issue) and not (
            previous and previous["run_number"] > last_bad and completed_green(previous_jobs.get(leg))
        ):
            continue
        number = issue["number"]
        if not recorded:
            writes.append((f"issues/{number}/comments", clean_comment(product_run, leg, jobs[leg])))
        writes.append((f"issues/{number}", {"state": "closed", "state_reason": "completed"}))
    writes.extend(retry_storage)
    summary = f"Product nightly: {len(failures)} failure fingerprint(s); {len(writes)} issue update(s)."
    return "\n\n".join([summary, *unresolved]), writes, bool(unresolved)


def issue_is_flaky(issue):
    return issue is not None and any(label["name"] == "flaky" for label in issue["labels"])


def publish_write(repo, path, payload):
    payload = dict(payload)
    close_on_create = payload.pop("_close_on_create", False)
    plan_parts = payload.pop("_nightly_plan", ())
    if "body" in payload:
        payload["body"] = bounded_body(payload["body"])
    result = gh(repo, path, payload=payload, method="PATCH" if "state" in payload else "POST")
    if plan_parts or close_on_create:
        number = json.loads(result)["number"] if path == "issues" else int(path.split("/")[1])
    if close_on_create:
        gh(repo, f"issues/{number}", payload={"state": "closed", "state_reason": "completed"}, method="PATCH")
    return [(f"issues/{number}/comments", {"body": part}) for part in plan_parts]


def reconciliation_plans(repo, run_id, attempt, ref):
    """Reconcile a trusted completed schedule when its in-run reporter did not succeed."""
    run_path = f"actions/runs/{run_id}"
    run = json.loads(gh(repo, run_path))
    path = run.get("path", "").split("@", 1)[0]
    if (path not in REPORTABLE_WORKFLOWS or not may_file(run, ref)
            or any((run.get(key) or {}).get("full_name") != repo for key in ("repository", "head_repository"))):
        yield "Not a trusted scheduled workflow on main; no issues filed.", [], False
        return
    if run["status"] != "completed" or run["run_attempt"] != attempt:
        yield "A newer attempt is active or complete; defer to that completion.", [], False
        return
    if run["conclusion"] not in RED | {"cancelled"}:
        yield "Run is not red or cancelled; reconciliation not needed.", [], False
        return

    def jobs_for(number):
        return list(pages(repo, f"{run_path}/attempts/{number}/jobs?per_page=100", "jobs"))

    jobs = jobs_for(attempt)
    if any(job["name"] in REPORT_NAMES and job["conclusion"] == "success" for job in jobs):
        yield "Primary reporter succeeded; reconciliation not needed.", [], False
        return
    if path == ".github/workflows/nightly-ci.yml":
        product_attempt = latest_product_attempt(repo, run, initial_jobs=jobs)
        if completed_green(product_attempt[1].get("gate")):
            reporters = list(normalize_timeouts(repo, (job for job in jobs if job["name"] in REPORT_NAMES)))
            if any(reportable_failure(run, job) for job in reporters):
                # The caller publishes this independently before requesting the recovery plan.
                summary, writes = plan(
                    *collect(repo, run_id, ref, run, reporters, report_workflow_failure=True, normalized=True), ref)
                yield summary, writes, False
        yield nightly_plan(repo, run, ref, product_attempt=product_attempt)
        return
    while attempt > 1 and not any(job["name"] not in REPORT_NAMES and job["conclusion"] not in (None, "skipped")
                                  for job in jobs):
        attempt -= 1
        jobs = jobs_for(attempt)
    summary, writes = plan(*collect(repo, run_id, ref, {**run, "run_attempt": attempt}, jobs,
                                    report_workflow_failure=True), ref)
    yield summary, writes, False


def reconcile(repo, run_id, attempt, ref):
    batches = list(reconciliation_plans(repo, run_id, attempt, ref))
    return ("\n\n".join(summary for summary, _, _ in batches),
            [write for _, writes, _ in batches for write in writes],
            any(incomplete for _, _, incomplete in batches))


def publish_writes(repo, writes, *, stop_on_error):
    failed, deferred = False, []
    # Complete the alert writes before uploading any large retry plans.
    for batch in (writes, deferred):
        for path, payload in batch:
            try:
                deferred.extend(publish_write(repo, path, payload))
            except (subprocess.CalledProcessError, subprocess.TimeoutExpired) as exc:
                failed = True
                print(f"Could not report {path}: {getattr(exc, 'stderr', None) or exc}", file=sys.stderr)
                if stop_on_error and batch is writes:
                    break
    return failed


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--fixture", type=Path)
    parser.add_argument("--dry-run", action="store_true")
    parser.add_argument("--product-nightly", action="store_true")
    parser.add_argument("--reconcile", type=int, help="Completed source workflow run ID")
    parser.add_argument("--source-attempt", type=int)
    parser.add_argument("--ref", default=os.environ.get("GITHUB_REF", ""))
    parser.add_argument("--summary", type=Path, default=os.environ.get("GITHUB_STEP_SUMMARY"))
    args = parser.parse_args()
    if args.fixture and (not args.dry_run or args.product_nightly or args.reconcile is not None):
        parser.error("--fixture requires --dry-run and cannot be used with live reporters")
    if args.reconcile is not None and (args.product_nightly or args.reconcile < 1
                                      or not args.source_attempt or args.source_attempt < 1):
        parser.error("--reconcile requires a positive run ID and --source-attempt")

    repo = os.environ.get("GITHUB_REPOSITORY")
    failed = False
    if args.fixture:
        data = json.loads(args.fixture.read_text())
        summary, writes = plan(
            data["run"], data["jobs"], data.get("logs", {}), data.get("previous_jobs", []),
            data.get("issues", []), args.ref,
        )
    elif args.reconcile is not None and not args.dry_run:
        for summary, writes, incomplete in reconciliation_plans(repo, args.reconcile, args.source_attempt, args.ref):
            report_summary(summary, args.summary)
            failed |= incomplete
            failed |= publish_writes(repo, writes, stop_on_error=True)
        return int(failed)
    elif args.reconcile is not None:
        summary, writes, failed = reconcile(repo, args.reconcile, args.source_attempt, args.ref)
    elif args.product_nightly:
        run = json.loads(gh(repo, f"actions/runs/{os.environ['GITHUB_RUN_ID']}"))
        summary, writes, failed = nightly_plan(repo, run, args.ref, os.environ.get("PRODUCT_RESULT"))
    else:
        run_id = os.environ["GITHUB_RUN_ID"]
        summary, writes = plan(*collect(repo, run_id, args.ref), args.ref)
    report_summary(summary, args.summary)
    if args.dry_run:
        print(json.dumps(writes, indent=2))
        return int(failed)

    failed |= publish_writes(repo, writes, stop_on_error=args.product_nightly)
    return int(failed)


def report_summary(summary, path):
    if path:
        with path.open("a") as output:
            print(summary, file=output)
    else:
        print(summary)


if __name__ == "__main__":
    sys.exit(main())
