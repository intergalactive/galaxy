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

from checkpoint_p02 import RIDS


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
RID_JOB = re.compile(r"(?:Build and test [\w-]+ / )?([\w-]+-(?:x64|arm64)) \((?:native|cross-build-only)\)")
NIGHTLY_ISSUE = re.compile(r"<!-- galaxy-nightly:(\d+):([a-f0-9]{64}):([a-f0-9]{64}) -->")
NIGHTLY_EVENT = re.compile(r"<!-- galaxy-nightly-(bad|clean):(\d+):(\d+) -->")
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


def job_failures(job, log, tests):
    if failed_step(job).get("name") == SPIKE_STEP:
        return [("step", SPIKE_STEP, SPIKE_STEP, "")]
    if tests:
        return [("test", identity, display, alias) for identity, display, alias in sorted(tests)]
    console = {test_display(match[1]) for line in ANSI.sub("", log).splitlines()
               if (match := LOG_TEST.fullmatch(LOG_PREFIX.sub("", line)))}
    console = {name for name in console if LOG_METHOD.fullmatch(name.partition("(")[0])}
    if console:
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


def product_failures(jobs):
    for leg, job in jobs.items():
        if job["conclusion"] not in RED:
            continue
        if leg == "gate" and any(other["conclusion"] in RED | {"cancelled", "skipped"}
                                 for name, other in jobs.items() if name != leg):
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


def attempt_jobs(repo, run, attempt):
    path = f"actions/runs/{run['id']}/attempts/{attempt}/jobs?per_page=100"
    return product_jobs(pages(repo, path, "jobs"))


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


def last_executions(repo, run, jobs, legs, conclusions=None):
    def eligible(job):
        return job["status"] == "completed" and (conclusions is None or job["conclusion"] in conclusions)

    executions = {leg: job for leg, job in jobs.items() if leg in legs and eligible(job)}
    for attempt in range(run["run_attempt"] - 1, 0, -1):
        missing = legs - executions.keys()
        if not missing:
            break
        executions.update({leg: job for leg, job in spike_recovery_jobs(attempt_jobs(repo, run, attempt)).items()
                           if leg in missing and eligible(job)})
    return executions


def nightly_evidence(repo, run, need_green, flaky_legs):
    previous, previous_jobs, last_green = None, {}, {}
    if need_green or flaky_legs:
        try:
            for candidate in nightly_history(repo, run):
                complete = candidate["status"] == "completed"
                clean_candidate = complete and candidate["conclusion"] != "cancelled"
                missing = need_green - last_green.keys()
                jobs = (spike_recovery_jobs(attempt_jobs(repo, candidate, candidate["run_attempt"]))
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
            jobs = (spike_recovery_jobs(attempt_jobs(repo, candidate, candidate["run_attempt"]))
                    if candidate["status"] in {"completed", "in_progress"} else {})
            # A red attempt rules out recovery in that run or any older run.
            observed_red = last_executions(repo, candidate, jobs, pending | eligible, conclusions=RED)
            pending -= observed_red.keys()
            eligible -= observed_red.keys()
            greens = ({leg: (candidate, jobs[leg]) for leg in pending if completed_green(jobs.get(leg))}
                      if candidate["status"] == "completed" and candidate["conclusion"] != "cancelled" else {})
            for leg, evidence in greens.items():
                single.setdefault(leg, (candidate["run_number"], *evidence))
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
        eligible.clear()
    return single, double, eligible


def issue_event(kind, run):
    return f"<!-- galaxy-nightly-{kind}:{run['run_number']}:{run['run_attempt']} -->"


def clean_comment(run, leg, job):
    return {"body": (f"{issue_event('clean', run)}\n"
                     f"Closing after {leg} passed at `{run['head_sha']}` "
                     f"in the [completed job]({job['html_url']}).")}


def nightly_events(repo, issue):
    number = issue["number"]
    bodies = [issue["body"]]
    author = (issue.get("user") or {}).get("id")
    for comment in pages(repo, f"issues/{number}/comments?per_page=100"):
        if author is not None and (comment.get("user") or {}).get("id") == author:
            bodies.append(comment["body"])
    return {(match[1], int(match[2]), int(match[3])) for body in bodies for line in body.splitlines()[:4]
            if (match := NIGHTLY_EVENT.fullmatch(line))}


def nightly_trx_evidence(repo, run, leg, job):
    path = f"actions/runs/{run['id']}/artifacts?name=trx-{leg}&per_page=100"
    try:
        artifacts = list(pages(repo, path, "artifacts"))
        # A partial rerun can leave an older upload under the same run and RID.
        relevant = [artifact for artifact in artifacts if not (
            artifact.get("created_at") and job.get("started_at") and artifact["created_at"] < job["started_at"]
        )]
        if not relevant:
            return False, set()
        active = [artifact for artifact in relevant if not artifact["expired"]]
        if len(active) == 1:
            data = gh(repo, f"actions/artifacts/{active[0]['id']}/zip", "--allow-escape-sequences", binary=True)
            with zipfile.ZipFile(io.BytesIO(data)) as archive:
                entries = [entry for entry in archive.infolist() if entry.filename.endswith(".trx")]
                return bool(entries), set(trx_failures(archive, entries))
    except (subprocess.CalledProcessError, subprocess.TimeoutExpired, ET.ParseError, zipfile.BadZipFile) as exc:
        print(f"Could not read TRX for {leg}: {exc}", file=sys.stderr)
    return None, set()


def nightly_plan(repo, run, ref):
    if not may_file(run, ref) or run.get("conclusion") == "cancelled":
        return "Not an active product nightly on main.", []

    workflow = run["workflow_id"]
    run_number, attempt = run["run_number"], run["run_attempt"]
    sha, url = run["head_sha"], run["html_url"]
    base = url.partition("/actions/runs/")[0]
    jobs = attempt_jobs(repo, run, attempt)
    # A reporter-only replay retries writes for the original product attempt.
    # Keep its failure identity without treating old greens as new evidence.
    while not jobs and attempt > 1:
        attempt -= 1
        jobs = attempt_jobs(repo, run, attempt)
    product_run = {**run, "run_attempt": attempt}
    replay = attempt != run["run_attempt"]
    issues, aliases = {}, {}
    for issue in pages(repo, f"issues?state=all&labels={LABEL}&per_page=100"):
        first_line, *metadata = (issue.get("body") or "").split("\n", 3)
        marker = NIGHTLY_ISSUE.fullmatch(first_line)
        if "pull_request" not in issue and marker and int(marker[1]) == workflow:
            key = (marker[2], marker[3])
            issues.setdefault(key, issue)
            if len(metadata) >= 2 and (alias := CONSOLE_ALIAS.fullmatch(metadata[1])):
                aliases.setdefault((marker[2], alias[1]), set()).add(key)

    sources, missing_trx = {}, False
    for leg, job in product_failures(jobs):
        try:
            log = gh(repo, f"actions/jobs/{job['id']}/logs", "--allow-escape-sequences")
        except (subprocess.CalledProcessError, subprocess.TimeoutExpired) as exc:
            print(f"Could not read log for {leg}: {exc}", file=sys.stderr)
            log = ""
        tests = set()
        if RID_JOB.fullmatch(job["name"].removeprefix(PRODUCT_PREFIX)):
            has_trx, tests = nightly_trx_evidence(repo, run, leg, job)
            missing_trx |= has_trx is False
        sources[leg] = (job, log, tests)

    failures = {}
    for leg, (job, log, tests) in sources.items():
        if leg == "OS coverage" and missing_trx and missing_coverage_inputs(job, log):
            continue
        leg_key = nightly_key(workflow, leg, "leg", "")
        for kind, identifier, display, alias in job_failures(job, log, tests):
            alias_key = nightly_key(workflow, leg, "console", alias) if alias else ""
            matches = ([key for key in aliases.get((leg_key, alias_key), ())
                        if matches_spike_identity(workflow, key, False)] if kind == "console" else ())
            key = (leg_key, nightly_key(workflow, leg, kind, identifier))
            if len(matches) == 1:
                key = next(iter(matches))
            elif len(matches) > 1:
                kind = "step"
                display = failed_step(job).get("name", "Job setup")
                key = (leg_key, nightly_key(workflow, leg, kind, display))
            moved = spike_compile_failed(leg, job)
            if moved:
                key = spike_issue_key(workflow)
            failures.setdefault(key, (SPIKE_JOB if moved else leg, job, kind, display, alias_key,
                                      job_error(job, log)[0]))

    jobs = spike_recovery_jobs(jobs)
    need_green = {failure[0] for key, failure in failures.items() if key not in issues}
    green_legs = {nightly_key(workflow, leg, "leg", ""): leg for leg, job in jobs.items()
                  if completed_green(job)}
    recovery = []
    for key, issue in issues.items():
        leg = SPIKE_JOB if key == spike_issue_key(workflow) else green_legs.get(key[0])
        if issue["state"] != "open" or not completed_green(jobs.get(leg)):
            continue
        events = nightly_events(repo, issue)
        recorded = ("clean", run_number, attempt) in events
        last_bad = max((n for kind, n, _ in events if kind == "bad"), default=run_number)
        # A reporter-only replay can finish a write, not contribute fresh recovery.
        if last_bad < run_number and (recorded or not replay):
            recovery.append((issue, leg, last_bad, recorded))
    flaky_legs = {leg for issue, leg, _, recorded in recovery if not recorded and issue_is_flaky(issue)}
    previous, previous_jobs, last_green, history_unavailable = nightly_evidence(
        repo, run, need_green, flaky_legs)
    single, double, eligible = {}, {}, set()
    if failures or recovery:
        flaky_failures = {failure[0] for key, failure in failures.items() if issue_is_flaky(issues.get(key))}
        single, double, eligible = newer_evidence(
            repo, product_run, jobs, {failure[0] for failure in failures.values()}, flaky_failures,
            {leg for _, leg, _, _ in recovery},
        )

    writes = []
    for key, (leg, job, kind, display, alias_key, error) in failures.items():
        job_url = job["html_url"]
        number = failed_step(job).get("number")
        log_url = f"{job_url}#step:{number}:1" if number else job_url
        details = (f"Workflow: {run['name']}\n\nLeg: {leg}\n\n"
                   f"[Run attempt {attempt}]({url}/attempts/{attempt}) · [Job]({job_url}) · [Logs]({log_url})\n\n"
                   f"Failed {'test' if kind == 'console' else kind}:\n\n"
                   f"    {display[:500]}\n\nDiagnostic:\n\n    {error}")
        issue = issues.get(key)
        events = nightly_events(repo, issue) if issue else set()
        recorded = ("bad", run_number, attempt) in events
        later = any((n, a) > (run_number, attempt) for _, n, a in events)
        last_bad = max((n for kind, n, _ in events if kind == "bad"), default=run_number)
        proved = (double if issue_is_flaky(issue) else single).get(leg)
        recovered = proved is not None and proved[0] > max(last_bad, run_number)
        if recovered:
            clean_run, clean_job = proved[1:]
            details += f"\n\nRecovered in [run {clean_run['run_number']}]({clean_job['html_url']})."
        if issue:
            if not replay and (recorded or later) and not (recovered and issue["state"] == "open"):
                continue
            number = issue["number"]
            if not (recorded or later or recovered) and issue["state"] == "closed":
                writes.append((f"issues/{number}", {"state": "open"}))
            if not recorded:
                status = "Recorded historical failure" if later or recovered else "Still failing"
                writes.append((f"issues/{number}/comments",
                               {"body": f"{issue_event('bad', product_run)}\n{status} at `{sha}`.\n\n{details}"}))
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
            writes.append(("issues", {
                "title": f"{run['name']}: {leg} failed"[:240],
                "labels": [LABEL, "bug", "P0"],
                "body": (f"<!-- galaxy-nightly:{workflow}:{key[0]}:{key[1]} -->\n"
                         f"{issue_event('bad', product_run)}{alias_marker}{clean_marker}\n\n"
                         f"First bad SHA: `{sha}`\n\nLast green SHA: {baseline}\n\n{details}"),
                **({"_close_on_create": True} if recovered else {}),
            }))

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
    return f"Product nightly: {len(failures)} failure fingerprint(s); {len(writes)} issue update(s).", writes


def issue_is_flaky(issue):
    return issue is not None and any(label["name"] == "flaky" for label in issue["labels"])


def publish_write(repo, path, payload):
    payload = dict(payload)
    close_on_create = payload.pop("_close_on_create", False)
    result = gh(repo, path, payload=payload, method="PATCH" if "state" in payload else "POST")
    if close_on_create:
        number = json.loads(result)["number"]
        gh(repo, f"issues/{number}", payload={"state": "closed", "state_reason": "completed"}, method="PATCH")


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
            publish_write(repo, path, payload)
        except (subprocess.CalledProcessError, subprocess.TimeoutExpired) as exc:
            failed = True
            print(f"Could not report {path}: {getattr(exc, 'stderr', None) or exc}", file=sys.stderr)
            if args.product_nightly:
                break
    return int(failed)


if __name__ == "__main__":
    sys.exit(main())
