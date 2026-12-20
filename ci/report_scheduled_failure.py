#!/usr/bin/env python3
"""Report red Actions jobs. --fixture PATH --dry-run exercises the same logic offline."""

import argparse
from collections import Counter
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys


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


def plan(run, jobs, logs, previous_jobs, issues, ref, priority=None):
    if run.get("conclusion") == "cancelled" or any(job["conclusion"] == "cancelled" for job in jobs):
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
                "labels": [LABEL, "bug", priority or ("P0" if previous_result == "success" else "P1")],
                "body": f"{marker}\n{details}\n\nFirst error:\n\n    {first}\n\nLog tail:\n\n{log_block}\n",
            }))
    if len(summary) == 2:
        summary.append("No red jobs.")
    if not may_file(run, ref):
        summary.append("Issues are filed only for scheduled or manually dispatched runs on main.")
    return "\n\n".join(summary), writes


def gh(repo, path, *args, payload=None):
    command = ["gh", "api", f"repos/{repo}/{path}", *args]
    if payload is not None:
        command += ["--method", "POST", "--input", "-"]
    return subprocess.run(command, input=json.dumps(payload) if payload is not None else None,
                          capture_output=True, text=True, check=True, timeout=60).stdout


def pages(repo, path, key=None):
    for page in json.loads(gh(repo, path, "--paginate", "--slurp")):
        yield from page[key] if key else page


def collect(repo, run_id, ref):
    run_path = f"actions/runs/{run_id}"
    run = json.loads(gh(repo, run_path))
    jobs = list(pages(repo, f"{run_path}/jobs?filter=latest&per_page=100", "jobs"))
    logs, previous_jobs, issues = {}, [], []
    if (run.get("conclusion") == "cancelled" or any(job["conclusion"] == "cancelled" for job in jobs)
            or not any(job["conclusion"] in RED for job in jobs)):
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


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--fixture", type=Path)
    parser.add_argument("--dry-run", action="store_true")
    parser.add_argument("--ref", default=os.environ.get("GITHUB_REF", ""))
    parser.add_argument("--summary", type=Path, default=os.environ.get("GITHUB_STEP_SUMMARY"))
    parser.add_argument("--priority", choices=["P0", "P1", "P2", "P3"],
                        default=os.environ.get("SCHEDULED_FAILURE_PRIORITY") or None)
    args = parser.parse_args()
    if args.fixture and not args.dry_run:
        parser.error("--fixture requires --dry-run")

    repo = os.environ.get("GITHUB_REPOSITORY")
    if args.fixture:
        data = json.loads(args.fixture.read_text())
        summary, writes = plan(
            data["run"], data["jobs"], data.get("logs", {}), data.get("previous_jobs", []),
            data.get("issues", []), args.ref, args.priority,
        )
    else:
        run_id = os.environ["GITHUB_RUN_ID"]
        summary, writes = plan(*collect(repo, run_id, args.ref), args.ref, args.priority)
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
            gh(repo, path, payload=payload)
        except (subprocess.CalledProcessError, subprocess.TimeoutExpired) as exc:
            failed = True
            print(f"Could not report {path}: {getattr(exc, 'stderr', None) or exc}", file=sys.stderr)
    return int(failed)


if __name__ == "__main__":
    sys.exit(main())
