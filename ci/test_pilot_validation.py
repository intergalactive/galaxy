import copy
import unittest

from classify_changes import DEFAULT_PR_RIDS
from pilot_validation import BRANCH, LABEL, validation_mode


class ValidationAuthorizationTests(unittest.TestCase):
    def setUp(self):
        self.repo = {"full_name": "example/galaxy"}
        self.event = {
            "action": "labeled", "label": {"name": LABEL}, "sender": {"login": "reviewer"},
            "pull_request": {"draft": True, "head": {"ref": BRANCH, "repo": self.repo.copy()},
                             "base": {"ref": "main", "repo": self.repo.copy()},
                             "labels": [{"name": LABEL}]},
        }

    def decide(self, event=None, **overrides):
        args = dict(event=self.event if event is None else event, repository=self.repo["full_name"], attempt="1",
                    reason="pr-verified-reduced", rids=list(DEFAULT_PR_RIDS), publish=True, full=False,
                    permission=lambda login: {"reviewer": "write"}[login])
        return validation_mode(**(args | overrides))

    def test_one_dedicated_opening_comparison_then_maintainer_label(self):
        baseline = copy.deepcopy(self.event)
        baseline["action"] = "opened"
        baseline["pull_request"]["labels"] = []
        self.assertEqual("comparison", self.decide(baseline, permission=self.no_permission_lookup))
        self.assertEqual("pilot", self.decide())

    def no_permission_lookup(self, login):
        self.fail(f"Unexpected collaborator lookup for {login}")

    def test_ordinary_events_and_external_prs_never_enable_validation(self):
        for mutate in (
            lambda e: e.update(action="synchronize"),
            lambda e: e["label"].update(name="different"),
            lambda e: e["pull_request"].update(draft=False),
            lambda e: e["pull_request"]["head"].update(ref="other"),
            lambda e: e["pull_request"]["head"].update(repo={"full_name": "fork/galaxy"}),
            lambda e: e["pull_request"]["base"].update(ref="release"),
        ):
            event = copy.deepcopy(self.event)
            mutate(event)
            self.assertEqual("", self.decide(event, permission=self.no_permission_lookup))

    def test_retry_full_or_non_publishing_plan_fails_closed(self):
        for overrides in (
            {"attempt": "2"}, {"full": True}, {"publish": False},
            {"reason": "pr-fallback"}, {"rids": [*DEFAULT_PR_RIDS, "osx-arm64"]},
        ):
            with self.subTest(overrides=overrides), self.assertRaises(ValueError):
                self.decide(permission=self.no_permission_lookup, **overrides)
        self.event["pull_request"]["labels"].append({"name": "ci:full"})
        with self.assertRaises(ValueError):
            self.decide(permission=self.no_permission_lookup)

    def test_label_from_read_or_triage_cannot_enable_either_pilot(self):
        for permission in ("read", "triage", "none", ""):
            with self.subTest(permission=permission), self.assertRaisesRegex(ValueError, "maintainer"):
                self.decide(permission=lambda _: permission)
