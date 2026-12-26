import json
import os
from pathlib import Path
import subprocess
from textwrap import dedent
import unittest
from unittest.mock import Mock, patch

import prepare_pilot_sample as sample


REPO = "example/galaxy"
HEAD = "a" * 40
BASE = "b" * 40
ROOT = Path(__file__).resolve().parents[1]


def product_step(name):
    workflow = (ROOT / ".github/workflows/ci-target.yml").read_text()
    step = workflow.split(f"      - name: {name}\n", 1)[1]
    return dedent(step.split("        run: |\n", 1)[1].split("\n      - name:", 1)[0])


def pr():
    repo = {"full_name": REPO}
    return {"state": "open", "draft": True, "head": {"sha": HEAD, "repo": repo.copy()},
            "base": {"ref": "main", "repo": repo.copy()}}


class PreparePilotTests(unittest.TestCase):
    def test_pr_must_match_head_and_be_a_same_repo_draft_on_main(self):
        sample.verify_pr(pr(), REPO, HEAD)
        for mutate in (
            lambda p: p["head"].update(sha=BASE),
            lambda p: p["head"]["repo"].update(full_name="fork/galaxy"),
            lambda p: p["base"].update(ref="other"),
            lambda p: p.update(draft=False),
            lambda p: p.update(state="closed"),
        ):
            candidate = pr()
            mutate(candidate)
            with self.assertRaises(ValueError):
                sample.verify_pr(candidate, REPO, HEAD)

    def test_sample_changed_between_api_check_and_fetch_is_rejected(self):
        env = {"GITHUB_REPOSITORY": REPO, "PR_NUMBER": "17", "GITHUB_SHA": BASE, "EXPECTED_SHA": HEAD}
        with patch.dict(os.environ, env), patch.object(sample, "api", return_value=pr()), \
                patch.object(sample, "command", side_effect=[b"", BASE.encode()]), \
                self.assertRaisesRegex(ValueError, "head moved"):
            sample.main()

    def test_comparison_reuse_requires_same_inputs_first_attempt_jobs_and_live_artifacts(self):
        run = {"id": 23, "display_title": f"Pilot validation PR 17 at {HEAD}", "head_sha": BASE, "run_attempt": 1}
        jobs = [{"name": f"Validation comparison {rid} / {rid} (native)", "conclusion": "success", "run_attempt": 1}
                for rid in sample.COHORT]
        artifacts = [{"name": f"validation-comparison-trx-{rid}", "expired": False} for rid in sample.COHORT]
        artifacts.append({"name": "validation-comparison-bin-osx-arm64", "expired": False})
        for candidate, results, evidence, expected in (
            (run, jobs, artifacts, "23"),
            (run | {"display_title": f"Pilot validation PR 17 at {BASE}"}, jobs, artifacts, ""),
            (run | {"head_sha": HEAD}, jobs, artifacts, ""),
            (run | {"run_attempt": 2}, jobs, artifacts, ""),
            (run, jobs[:-1], artifacts, ""),
            (run, jobs, [*artifacts[:-1], artifacts[-1] | {"expired": True}], ""),
        ):
            with self.subTest(candidate=candidate, expected=expected):
                get = Mock(side_effect=[{"workflow_runs": [candidate]}, {"jobs": results}, {"artifacts": evidence}])
                self.assertEqual(expected, sample.comparison_run(REPO, "17", HEAD, BASE, "24", "2026-12-20", get))

    def test_product_guard_rejects_retries_and_non_main_before_checkout(self):
        script = product_step("Require first-attempt main dispatch for validation")
        base = dict(GITHUB_EVENT_NAME="workflow_dispatch", GITHUB_REF="refs/heads/main",
                    GITHUB_RUN_ATTEMPT="1", VALIDATION_MODE="pilot", VALIDATION_SHA=HEAD)
        for changes in ({}, {"GITHUB_RUN_ATTEMPT": "2"}, {"GITHUB_EVENT_NAME": "pull_request"},
                        {"GITHUB_REF": "refs/heads/sample"}, {"VALIDATION_SHA": "invalid"},
                        {"VALIDATION_MODE": ""}):
            with self.subTest(changes=changes):
                rc = subprocess.run(["bash", "-e", "-c", script], env=os.environ | base | changes,
                                    timeout=10).returncode
                self.assertEqual(not changes, rc == 0)

    def test_product_checkout_must_match_the_dispatched_sha(self):
        script = 'git() { printf "%s\\n" "$CHECKED_OUT_SHA"; }\n' + product_step("Verify exact validation checkout")
        for sha in (HEAD, BASE):
            with self.subTest(sha=sha):
                result = subprocess.run(["bash", "-e", "-c", script],
                                        env=dict(os.environ, EXPECTED_SHA=HEAD, CHECKED_OUT_SHA=sha,
                                                 GITHUB_STEP_SUMMARY=os.devnull), timeout=10)
                self.assertEqual(sha == HEAD, result.returncode == 0)
