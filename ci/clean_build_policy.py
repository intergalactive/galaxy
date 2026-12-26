"""Select the Linux-once clean-build pilot only from a verified base plan."""

import json
import os
from pathlib import Path

from classify_changes import DEFAULT_PR_RIDS


def linux_once(enabled, event, reason, selected, labels, full_requested):
    return (enabled == "true" and event == "pull_request" and not full_requested
            and reason == "pr-verified-reduced"
            and isinstance(selected, list)
            and all(isinstance(rid, str) for rid in selected)
            and sorted(selected) == sorted(DEFAULT_PR_RIDS)
            and isinstance(labels, list)
            and all(isinstance(label, str) and not label.startswith("ci:") for label in labels))


def main():
    enabled = False
    try:
        event = os.environ["GITHUB_EVENT_NAME"]
        if event == "pull_request" and os.environ.get("CI_LINUX_ONCE_CLEAN_BUILD") == "true":
            labels = json.loads(Path(os.environ["GITHUB_EVENT_PATH"]).read_bytes())["pull_request"]["labels"]
            enabled = linux_once("true", event, os.environ["PLAN_REASON"], json.loads(os.environ["SELECTED_RIDS"]),
                                 [label["name"] for label in labels], os.environ.get("FULL_REQUESTED") == "true")
    except (KeyError, OSError, TypeError, ValueError):
        pass
    print(f"linux_once={str(enabled).lower()}")


if __name__ == "__main__":
    main()
