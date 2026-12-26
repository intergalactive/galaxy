#!/usr/bin/env python3
"""Report failures and recovery of trusted main-push CI attempts."""

import argparse
import html
import json
import os
import re
import subprocess

from report_scheduled_failure import (
    LOG_METHOD, RED, RID_JOB, bounded_body, console_failed_tests, failed_step, gh, pages,
    product_trx_evidence, publish_writes, reporter_bodies,
)


ISSUE = "<!-- galaxy-main-ci -->"
EVENT = re.compile(r"<!-- galaxy-main-ci-(bad|clean):(\d+):(\d+) -->")
CI_PATH = ".github/workflows/ci.yml"
READ_ERRORS = (subprocess.CalledProcessError, subprocess.TimeoutExpired)


def trusted(repo, run):
    return (run.get("path", "").split("@", 1)[0] == CI_PATH
            and run.get("head_branch") == "main" and run.get("event") == "push"
            and run.get("status") == "completed"
            and all((run.get(key) or {}).get("full_name") == repo for key in ("repository", "head_repository"))
            and re.fullmatch(r"[a-f0-9]{40}", run.get("head_sha", "")))


def position(run):
    return run["run_number"], run["run_attempt"]


def event(kind, run):
    number, attempt = position(run)
    return f"<!-- galaxy-main-ci-{kind}:{number}:{attempt} -->"


def open_incident(repo):
    path = "issues?state=open&creator=github-actions%5Bbot%5D&per_page=100"
    matches = [issue for issue in pages(repo, path)
               if not issue.get("pull_request")
               and (issue.get("user") or {}).get("login") == "github-actions[bot]"
               and (issue.get("body") or "").startswith(ISSUE + "\n")]
    if len(matches) > 1:
        raise ValueError("Multiple open main CI incidents; consolidate them before retrying.")
    return matches[0] if matches else None


def receipt_positions(repo, issue):
    bad, clean = set(), set()
    for body in reporter_bodies(repo, issue):
        for line in body.splitlines()[:2]:
            if match := EVENT.fullmatch(line):
                (bad if match[1] == "bad" else clean).add((int(match[2]), int(match[3])))
    return bad, clean


def newer_result(repo, run, conclusion):
    path = (f"actions/workflows/{run['workflow_id']}/runs"
            f"?branch=main&event=push&status={conclusion}&per_page=20")
    history = json.loads(gh(repo, path))["workflow_runs"]
    return any(trusted(repo, other) and other["conclusion"] == conclusion and position(other) > position(run)
               for other in history)


def associated_pr(repo, sha):
    try:
        prs = [pr for pr in pages(repo, f"commits/{sha}/pulls?per_page=100")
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


def failed_tests(repo, run, job):
    tests = set()
    if leg := RID_JOB.fullmatch(job["name"]):
        _, tests = product_trx_evidence(repo, run, leg[1], job)
    names = {name for identity, _, _ in tests if LOG_METHOD.fullmatch(name := json.loads(identity)[0])}
    if not names:
        try:
            log = gh(repo, f"actions/jobs/{job['id']}/logs", "--allow-escape-sequences")
        except READ_ERRORS:
            return []
        names = {display.partition("(")[0] for display in console_failed_tests(log)}
    return sorted(names)


def failed_legs(repo, run):
    path = f"actions/runs/{run['id']}/attempts/{run['run_attempt']}/jobs?per_page=100"
    try:
        bad = [job for job in pages(repo, path, "jobs") if job.get("conclusion") in RED]
    except READ_ERRORS:
        return "Unavailable (could not read jobs). See the CI run linked above."
    specific = [job for job in bad if job["name"] != "gate"]
    if not bad:
        return "No failing job was attributed by Actions. See the CI run linked above."
    lines = []
    for job in specific or bad:
        step = failed_step(job).get("name")
        context = f"; step {literal(step)}" if step else ""
        link = f"https://github.com/{repo}/actions/runs/{run['id']}/job/{job['id']}"
        lines.append(f"- {literal(job['name'])} ([job]({link}); {job['conclusion']}{context})")
        names = failed_tests(repo, run, job)
        lines.extend(f"  - {literal(name)}" for name in names[:30])
        if len(names) > 30:
            lines.append(f"  - {len(names) - 30} more failed test names in the job evidence.")
    return "\n".join(lines)


def plan(repo, run_id, attempt, ref):
    if ref != "refs/heads/main":
        return "Reporter is not running on main.", []
    run = json.loads(gh(repo, f"actions/runs/{run_id}"))
    if run["run_attempt"] != attempt:
        if trusted(repo, run) and run["conclusion"] == "success" and run["run_attempt"] > attempt:
            return "The same main push has a newer successful attempt.", []
        run = json.loads(gh(repo, f"actions/runs/{run_id}/attempts/{attempt}"))
    if not trusted(repo, run) or run["id"] != run_id or run["run_attempt"] != attempt:
        return "Not a trusted completed CI push to main.", []
    if run["conclusion"] not in {"failure", "success"}:
        return "Not a failure or a recovery; no issue update.", []

    issue = open_incident(repo)
    bad, clean = receipt_positions(repo, issue) if issue else (set(), set())
    current = position(run)
    link = f"https://github.com/{repo}/actions/runs/{run_id}/attempts/{attempt}"
    sha = run["head_sha"]
    commit = f"[`{sha}`](https://github.com/{repo}/commit/{sha})"
    target = f"issues/{issue['number']}/comments" if issue else "issues"
    if run["conclusion"] == "success":
        if not bad or current <= max(bad | clean) or (clean and max(clean) > max(bad)):
            return "No outstanding main CI incident to recover.", []
        if newer_result(repo, run, "failure"):
            return "A newer main push already failed; this green attempt cannot confirm recovery.", []
        body = (f"{event('clean', run)}\nMain is green at {commit} in the [successful CI attempt]({link}). "
                "Leaving this issue open for human triage or the fix PR.")
        return "Record main CI recovery.", [(target, {"body": body})]

    if current in bad or any(green > current for green in clean):
        return "Failure already recorded or superseded by a newer successful main push.", []
    try:
        if newer_result(repo, run, "success"):
            return "Failure superseded by a newer successful main push.", []
    except READ_ERRORS:
        print("Could not verify newer green CI evidence; reporting the failure.")
    prefix = "" if issue else ISSUE + "\n"
    body = bounded_body(
        f"{prefix}{event('bad', run)}\nMain CI failed at {commit} "
        f"(associated PR: {associated_pr(repo, sha)}).\n\n"
        f"[Failed CI attempt]({link})\n\n### Failing jobs and available test names\n\n{failed_legs(repo, run)}"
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
