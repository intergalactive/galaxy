from collections import Counter
from pathlib import Path
import unittest

from classify_changes import DEFAULT_PR_RIDS, RIDS, select_rids
from clean_build_policy import linux_once
from verify_test_tiers import CLEAN_BUILD_TESTS, require_parity


class TestTierParity(unittest.TestCase):
    def setUp(self):
        base, schema = self.assemblies = [Path("Base.Tests.dll"), Path("SchemaGen.Tests.dll")]
        self.clean = Counter(((base, "clean-base", CLEAN_BUILD_TESTS[0]),
                              (schema, "clean-schema", CLEAN_BUILD_TESTS[1])))
        self.secondary = Counter(((base, "theory-0", "Base.Tests.UntaggedTheory"),
                                  (base, "theory-1", "Base.Tests.UntaggedTheory")))
        self.full = self.clean + self.secondary

    def test_untagged_theory_rows_must_survive_with_their_ids(self):
        require_parity(self.full, self.clean, self.secondary, self.assemblies)
        dropped = self.secondary - Counter([next(iter(self.secondary))])
        with self.assertRaisesRegex(ValueError, "not a complete, disjoint partition"):
            require_parity(self.full, self.clean, dropped, self.assemblies)

    def test_new_case_cannot_move_to_clean_build_partition(self):
        new = Counter([(self.assemblies[0], "new-case", "Base.Tests.NewProof")])
        with self.assertRaisesRegex(ValueError, "exactly the two reviewed tests"):
            require_parity(self.full + new, self.clean + new, self.secondary, self.assemblies)


class CleanBuildPolicyTests(unittest.TestCase):
    def decide(self, **overrides):
        valid = dict(enabled="true", event="pull_request", reason="pr-verified-reduced",
                     selected=list(DEFAULT_PR_RIDS), labels=[], full_requested=False)
        return linux_once(**(valid | overrides))

    def test_only_explicit_opt_in_and_base_verified_three_leg_pr_can_defer(self):
        self.assertTrue(self.decide(labels=["bug", "P2"]))
        for overrides in (
            {"enabled": ""}, {"enabled": "false"}, {"reason": "pr-fallback"},
            {"reason": "pr-verified-full", "selected": list(RIDS)},
            {"reason": "pr-verified-docs", "selected": []},
            {"selected": [*DEFAULT_PR_RIDS, "osx-arm64"]},
            {"selected": ["linux-x64", "win-x64", "win-x64"]},
            {"labels": ["ci:full"]}, {"labels": ["ci:linux-x64"]}, {"full_requested": True},
        ):
            with self.subTest(overrides=overrides):
                self.assertFalse(self.decide(**overrides))

    def test_non_pr_events_and_platform_or_toolchain_risk_keep_full_coverage(self):
        for event in ("push", "merge_group", "schedule", "workflow_dispatch", "workflow_call"):
            with self.subTest(event=event):
                self.assertFalse(self.decide(event=event))
        for paths, platform in ((["global.json"], False),
                                (["src/Galaxy.Base/Ids/IdTable.gs"], True)):
            with self.subTest(paths=paths):
                selected = list(select_rids(paths, [], lambda _: platform))
                self.assertEqual(list(RIDS), selected)
                self.assertFalse(self.decide(selected=selected))
