"""Authorize the comparison and pilot for the dedicated draft PR."""

import json
import os
from pathlib import Path
import re
import subprocess

from classify_changes import DEFAULT_PR_RIDS


BRANCH = "ci/pilot-validation-sample"
LABEL = "ci:validate-pilots"
COHORT = (*DEFAULT_PR_RIDS, "osx-arm64")


def validation_mode(event, repository, attempt, reason, rids, publish, full, permission):
    pr = event.get("pull_request", {})
    if (pr.get("head", {}).get("ref") != BRANCH or pr.get("draft") is not True
            or pr.get("head", {}).get("repo", {}).get("full_name") != repository
            or pr.get("base", {}).get("ref") != "main"
            or pr.get("base", {}).get("repo", {}).get("full_name") != repository):
        return ""
    action = event.get("action")
    if action != "opened" and (action != "labeled" or event.get("label", {}).get("name") != LABEL):
        return ""
    ci_labels = {item["name"] for item in pr["labels"] if item["name"].startswith("ci:")}
    expected_labels = {LABEL} if action == "labeled" else set()
    if (attempt != "1" or full or reason != "pr-verified-reduced" or rids != list(DEFAULT_PR_RIDS)
            or not publish or ci_labels != expected_labels):
        raise ValueError("Pilot validation requires the initial attempt of a verified, publish-enabled low-risk draft PR")
    if action == "opened":
        return "comparison"
    login = event.get("sender", {}).get("login", "")
    if not re.fullmatch(r"[A-Za-z0-9-]{1,39}", login) or permission(login) not in {"admin", "maintain", "write"}:
        raise ValueError("Pilot validation requires a maintainer with repository write access")
    return "pilot"


def main():
    repository = os.environ["GITHUB_REPOSITORY"]

    def permission(login):
        return subprocess.check_output(
            ["gh", "api", f"repos/{repository}/collaborators/{login}/permission", "--jq", ".permission"],
            text=True, timeout=30,
        ).strip()

    mode = validation_mode(
        json.loads(Path(os.environ["GITHUB_EVENT_PATH"]).read_bytes()), repository, os.environ["GITHUB_RUN_ATTEMPT"],
        os.environ["PLAN_REASON"], json.loads(os.environ["SELECTED_RIDS"] or "[]"),
        os.environ["RUN_PUBLISH"] == "true", os.environ.get("FULL_REQUESTED") == "true", permission,
    )
    if mode:
        with open(os.environ["GITHUB_OUTPUT"], "a", encoding="utf-8") as output:
            print(f"mode={mode}\nrids={json.dumps(COHORT, separators=(',', ':'))}", file=output)


if __name__ == "__main__":
    try:
        main()
    except (ValueError, KeyError, OSError, subprocess.SubprocessError) as exc:
        raise SystemExit(str(exc)) from exc
