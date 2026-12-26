from collections import Counter
from pathlib import Path
import unittest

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
