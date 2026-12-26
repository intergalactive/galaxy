#!/usr/bin/env python3
"""Report failures and recovery of trusted main-push CI attempts."""

import argparse
import html
import json
import os
import re
import subprocess
import time

from report_scheduled_failure import (
    LOG_METHOD, RED, RID_JOB, bounded_body, console_failed_tests, failed_step, gh, pages,
    normalize_timeouts, product_trx_evidence, publish_writes, reporter_bodies,
)


ISSUE = "<!-- galaxy-main-ci -->"
EVENT = re.compile(r"<!-- galaxy-main-ci-(bad|clean):(\d+):(\d+) -->")
CI_PATH = ".github/workflows/ci.yml"
READ_ERRORS = (subprocess.CalledProcessError, subprocess.TimeoutExpired)
RUN_FAILURES = {"failure", "timed_out"}
DECISION_SECONDS = 240
EVIDENCE_SECONDS = 120


def trusted(repo, run, *, completed=True):
    return (run.get("path", "").split("@", 1)[0] == CI_PATH
            and run.get("head_branch") == "main" and run.get("event") == "push"
            and (not completed or run.get("status") == "completed")
            and all((run.get(key) or {}).get("full_name") == repo for key in ("repository", "head_repository"))
            and re.fullmatch(r"[a-f0-9]{40}", run.get("head_sha", "")))


def position(run):
    return run["run_number"], run["run_attempt"]


def event(kind, run):
    number, attempt = position(run)
    return f"<!-- galaxy-main-ci-{kind}:{number}:{attempt} -->"


def incidents(repo, state, deadline):
    path = f"issues?state={state}&creator=github-actions%5Bbot%5D&per_page=100"
    return [issue for issue in pages(repo, path, deadline=deadline)
            if not issue.get("pull_request")
            and (issue.get("user") or {}).get("login") == "github-actions[bot]"
            and (issue.get("body") or "").startswith(ISSUE + "\n")]


def open_incident(issues):
    matches = [issue for issue in issues if issue["state"] == "open"]
    if len(matches) > 1:
        raise ValueError("Multiple open main CI incidents; consolidate them before retrying.")
    return matches[0] if matches else None


def receipt_positions(repo, issue, deadline):
    bad, clean = set(), set()
    for body in reporter_bodies(repo, issue, deadline=deadline):
        for line in body.splitlines()[:2]:
            if match := EVENT.fullmatch(line):
                (bad if match[1] == "bad" else clean).add((int(match[2]), int(match[3])))
    return bad, clean


def attempt_details(repo, latest, attempt, deadline):
    run = (latest if latest["run_attempt"] == attempt else
           json.loads(gh(repo, f"actions/runs/{latest['id']}/attempts/{attempt}", deadline=deadline)))
    if (trusted(repo, run) and run["run_attempt"] == attempt
            and all(run[key] == latest[key] for key in ("id", "run_number", "head_sha", "workflow_id"))):
        return run
    return None


def newer_attempts(repo, latest, after, deadline, *, best_effort=False):
    for attempt in range(latest["run_attempt"], after, -1):
        try:
            run = attempt_details(repo, latest, attempt, deadline)
        except READ_ERRORS:
            if not best_effort:
                raise
            continue
        if run:
            yield run


def newer_push_attempts(repo, run, path, deadline, *, best_effort=False):
    page = 1
    while True:
        history = json.loads(gh(repo, f"{path}&per_page=100&page={page}", deadline=deadline))["workflow_runs"]
        for other in history:
            if other["run_number"] <= run["run_number"]:
                return
            if trusted(repo, other, completed=False):
                yield from newer_attempts(repo, other, 0, deadline, best_effort=best_effort)
        if len(history) < 100:
            return
        page += 1


def push_history_path(run):
    return f"actions/workflows/{run['workflow_id']}/runs?branch=main&event=push"


def superseded(repo, run, latest, deadline):
    if any(other["conclusion"] == "success" for other in
           newer_attempts(repo, latest, run["run_attempt"], deadline, best_effort=True)):
        return True
    path = push_history_path(run)
    # Common case: a newer push's latest attempt passed. Only inspect attempt
    # history when the filtered list cannot see a previous green.
    green = json.loads(gh(repo, f"{path}&status=success&per_page=1", deadline=deadline))["workflow_runs"]
    if any(trusted(repo, other) and other["conclusion"] == "success" and position(other) > position(run)
           for other in green):
        return True
    return any(other["conclusion"] == "success" for other in
               newer_push_attempts(repo, run, path, deadline, best_effort=True))


def newer_failure(repo, run, latest, deadline):
    def red(other):
        return (other["conclusion"] in RUN_FAILURES
                or other["conclusion"] == "cancelled" and bool(failed_jobs(repo, other, deadline)))

    # Unlike a failure alert, a recovery comment needs verified evidence.
    return (any(map(red, newer_attempts(repo, latest, run["run_attempt"], deadline)))
            or any(map(red, newer_push_attempts(repo, run, push_history_path(run), deadline))))


def associated_pr(repo, sha, deadline):
    try:
        prs = [pr for pr in pages(repo, f"commits/{sha}/pulls?per_page=100", deadline=deadline)
               if pr.get("merged_at") and pr.get("base", {}).get("ref") == "main"
               and (pr["base"].get("repo") or {}).get("full_name") == repo]
    except READ_ERRORS:
        return "Unavailable (could not look up associated PRs)."
    exact = [pr for pr in prs if pr.get("merge_commit_sha") == sha]
    candidates = exact or prs
    if len(candidates) != 1:
        return "No unique merged PR found."
    number = candidates[0]["number"]
    return f"[#{number}](https://github.com/{repo}/pull/{number})"


def literal(text):
    # Use a code span rendered as HTML; never issue mentions or Markdown links from evidence.
    sanitized = " ".join(text.split())[:250]
    return "<code>" + html.escape(sanitized).replace("@", "&#64;") + "</code>"


def failed_tests(repo, run, job, deadline):
    if time.monotonic() >= deadline:
        return []
    tests = set()
    if leg := RID_JOB.fullmatch(job["name"]):
        _, tests = product_trx_evidence(repo, run, leg[1], job, deadline=deadline)
    names = {name for identity, _, _ in tests if LOG_METHOD.fullmatch(name := json.loads(identity)[0])}
    if not names and time.monotonic() < deadline:
        try:
            log = gh(repo, f"actions/jobs/{job['id']}/logs", "--allow-escape-sequences", deadline=deadline)
        except READ_ERRORS:
            return []
        names = {display.partition("(")[0] for display in console_failed_tests(log)}
    return sorted(names)


def failed_jobs(repo, run, deadline):
    path = f"actions/runs/{run['id']}/attempts/{run['run_attempt']}/jobs?per_page=100"
    cancelled = run["conclusion"] == "cancelled"
    try:
        jobs = list(pages(repo, path, "jobs", deadline=deadline))
    except READ_ERRORS:
        if cancelled:
            raise
        return None
    bad = []
    unverified = None
    for job in jobs:
        try:
            [job] = normalize_timeouts(repo, [job], deadline=deadline)
        except READ_ERRORS as exc:
            unverified = exc
        if job.get("conclusion") in ({"timed_out"} if cancelled else RED):
            bad.append(job)
    if cancelled and not bad and unverified is not None:
        raise unverified
    return bad


def failed_legs(repo, run, bad, deadline):
    if bad is None:
        return "Unavailable (could not read jobs). See the CI run linked above."
    specific = [job for job in bad if job["name"] != "gate"]
    if not bad:
        return "No failing job was attributed by Actions. See the CI run linked above."
    lines = []
    for job in specific or bad:
        step = failed_step(job).get("name")
        context = f"; step {literal(step)}" if step else ""
        if diagnostic := job.get("timeout_diagnostic"):
            context += f"; {literal(diagnostic)}"
        link = f"https://github.com/{repo}/actions/runs/{run['id']}/job/{job['id']}"
        lines.append(f"- {literal(job['name'])} ([job]({link}); {job['conclusion']}{context})")
        names = failed_tests(repo, run, job, deadline)
        lines.extend(f"  - {literal(name)}" for name in names[:30])
        if len(names) > 30:
            lines.append(f"  - {len(names) - 30} more failed test names in the job evidence.")
    if time.monotonic() >= deadline:
        lines.extend(("", "Optional test evidence was limited by the reporter deadline."))
    return "\n".join(lines)


def plan(repo, run_id, attempt, ref):
    if ref != "refs/heads/main":
        return "Reporter is not running on main.", []
    decision_deadline = time.monotonic() + DECISION_SECONDS
    latest = json.loads(gh(repo, f"actions/runs/{run_id}", deadline=decision_deadline))
    if latest["id"] != run_id or not trusted(repo, latest, completed=False) or latest["run_attempt"] < attempt:
        return "Not a trusted completed CI push to main.", []
    run = attempt_details(repo, latest, attempt, decision_deadline)
    if not run or run["conclusion"] not in RUN_FAILURES | {"success", "cancelled"}:
        return "Not a failure or a recovery; no issue update.", []
    cancelled = run["conclusion"] == "cancelled"
    if cancelled:
        bad_jobs = failed_jobs(repo, run, min(decision_deadline, time.monotonic() + 60))
        if not bad_jobs:
            return "Cancelled without a verified timeout; no issue update.", []

    recovery = run["conclusion"] == "success"
    issues = incidents(repo, "open" if recovery else "all", decision_deadline)
    issue = open_incident(issues)
    bad, clean = receipt_positions(repo, issue, decision_deadline) if issue else (set(), set())
    current = position(run)
    link = f"https://github.com/{repo}/actions/runs/{run_id}/attempts/{attempt}"
    sha = run["head_sha"]
    commit = f"[`{sha}`](https://github.com/{repo}/commit/{sha})"
    target = f"issues/{issue['number']}/comments" if issue else "issues"
    if recovery:
        if not bad or current <= max(bad | clean) or (clean and max(clean) > max(bad)):
            return "No outstanding main CI incident to recover.", []
        if newer_failure(repo, run, latest, decision_deadline):
            return "A newer main CI attempt already failed; this green attempt cannot confirm recovery.", []
        body = (f"{event('clean', run)}\nMain is green at {commit} in the [successful CI attempt]({link}). "
                "Leaving this issue open for human triage or the fix PR.")
        return "Record main CI recovery.", [(target, {"body": body})]

    if (current in bad or any(green > current for green in clean)
            or any(current in receipt_positions(repo, closed, decision_deadline)[0]
                   for closed in issues if closed["state"] == "closed")):
        return "Failure already recorded or superseded by a newer successful main push.", []
    try:
        if superseded(repo, run, latest, min(decision_deadline, time.monotonic() + 60)):
            return "Failure superseded by a newer successful main push.", []
    except READ_ERRORS:
        print("Could not verify newer green CI evidence; reporting the failure.")
    if not cancelled:
        bad_jobs = failed_jobs(repo, run, min(decision_deadline, time.monotonic() + 60))
    evidence_deadline = time.monotonic() + EVIDENCE_SECONDS
    prefix = "" if issue else ISSUE + "\n"
    body = bounded_body(
        f"{prefix}{event('bad', run)}\nMain CI failed at {commit} "
        f"(associated PR: {associated_pr(repo, sha, evidence_deadline)}).\n\n"
        f"[Failed CI attempt]({link})\n\n### Failing jobs and available test names\n\n"
        f"{failed_legs(repo, run, bad_jobs, evidence_deadline)}"
    )
    payload = {"body": body}
    if not issue:
        payload.update(title="Main CI is red", labels=["bug", "P0"])
    return "Report failed main CI attempt.", [(target, payload)]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--run", type=int, required=True)
    parser.add_argument("--attempt", type=int, required=True)
    args = parser.parse_args()
    if min(args.run, args.attempt) < 1:
        parser.error("run and attempt must be positive")
    repo = os.environ["GITHUB_REPOSITORY"]
    summary, writes = plan(repo, args.run, args.attempt, os.environ.get("GITHUB_REF"))
    print(summary)
    return int(publish_writes(repo, writes, stop_on_error=True))


if __name__ == "__main__":
    raise SystemExit(main())
