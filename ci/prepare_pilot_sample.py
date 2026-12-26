"""Resolve the exact validation sample using only the trusted main checkout."""

from datetime import datetime, timedelta, timezone
import json
import os
import re
import subprocess

from classify_changes import DEFAULT_PR_RIDS, classify, decode_diff, git_platform_source, select_rids


COHORT = (*DEFAULT_PR_RIDS, "osx-arm64")


def command(*args):
    return subprocess.check_output(args, timeout=60)


def api(path):
    return json.loads(command("gh", "api", path))


def verify_pr(pr, repository, sha):
    head, base = pr["head"], pr["base"]
    if (pr["state"] != "open" or not pr["draft"] or head["sha"] != sha
            or head["repo"]["full_name"] != repository or base["repo"]["full_name"] != repository
            or base["ref"] != "main"):
        raise ValueError("Expected an open same-repository draft PR on main with the exact requested head SHA")


def comparison_run(repo, pr, sha, base_sha, current_run, date, get=api):
    workflow = f"repos/{repo}/actions/workflows/pilot-validation.yml"
    runs = get(f"{workflow}/runs?branch=main&event=workflow_dispatch&status=completed&created=%3E%3D{date}&per_page=10")
    title = f"Pilot validation PR {pr} at {sha}"
    required = {f"Validation comparison {rid} / {rid} (native)" for rid in COHORT}
    evidence = {f"validation-comparison-trx-{rid}" for rid in COHORT} | {"validation-comparison-bin-osx-arm64"}
    for run in runs["workflow_runs"]:
        if (str(run["id"]) == current_run or run["display_title"] != title or run["head_sha"] != base_sha
                or run["run_attempt"] != 1):
            continue
        path = f"repos/{repo}/actions/runs/{run['id']}"
        jobs = get(f"{path}/attempts/1/jobs?per_page=100")["jobs"]
        passed = {job["name"] for job in jobs if job["conclusion"] == "success" and job["run_attempt"] == 1}
        if not required <= passed:
            continue
        artifacts = get(f"{path}/artifacts?per_page=100")["artifacts"]
        if evidence <= {item["name"] for item in artifacts if not item["expired"]}:
            return str(run["id"])
    return ""


def main():
    repo = os.environ["GITHUB_REPOSITORY"]
    pr = os.environ["PR_NUMBER"]
    sha = os.environ["EXPECTED_SHA"]
    base = os.environ["GITHUB_SHA"]
    if not re.fullmatch(r"[1-9][0-9]{0,9}", pr) or not re.fullmatch(r"[0-9a-f]{40}", sha):
        raise ValueError("Provide a canonical PR number and lowercase 40-character expected head SHA")
    verify_pr(api(f"repos/{repo}/pulls/{pr}"), repo, sha)
    command("git", "fetch", "--no-tags", "origin", f"refs/pull/{pr}/head")
    if command("git", "rev-parse", "FETCH_HEAD").decode().strip() != sha:
        raise ValueError("PR head moved while fetching; refusing to validate")
    merge_base = command("git", "merge-base", base, sha).decode().strip()
    if merge_base != base:
        raise ValueError("The validation sample must be based on the dispatched main revision")
    changed = decode_diff(command("git", "diff", "--name-only", "-z", "--no-renames", merge_base, sha, "--"))
    product, publishing, wire = classify(changed)
    selected = select_rids(changed, [], lambda paths: git_platform_source(merge_base, sha, paths))
    if (product or selected) and (selected != DEFAULT_PR_RIDS or not publishing or wire):
        raise ValueError("Use a docs-only or publish-enabled low-risk sample that does not change Wire inputs")

    recent = (datetime.now(timezone.utc) - timedelta(days=7)).date().isoformat()
    reused = comparison_run(repo, pr, sha, base, os.environ["GITHUB_RUN_ID"], recent)
    modes = ["pilot"] if reused else ["pilot", "comparison"]
    with open(os.environ["GITHUB_OUTPUT"], "a", encoding="utf-8") as output:
        print(f"sha={sha}\nmodes={json.dumps(modes)}\ncomparison_run={reused}", file=output)


if __name__ == "__main__":
    try:
        main()
    except (ValueError, KeyError, OSError, subprocess.SubprocessError) as exc:
        raise SystemExit(str(exc)) from exc
