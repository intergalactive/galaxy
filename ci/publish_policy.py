import json
import os


def deferred_rid(event, rids, plan_reason, enabled):
    if enabled and event == "pull_request" and plan_reason == "pr-verified-reduced" and "osx-arm64" in rids:
        return "osx-arm64"
    return ""


if __name__ == "__main__":
    rid = deferred_rid(os.environ["GITHUB_EVENT_NAME"], json.loads(os.environ["SELECTED_RIDS"] or "[]"),
                       os.environ["PLAN_REASON"], os.environ["ALLOW_MACOS_R2R_DEFERRAL"] == "true")
    with open(os.environ["GITHUB_OUTPUT"], "a", encoding="utf-8") as output:
        output.write(f"deferred_rid={rid}\n")
