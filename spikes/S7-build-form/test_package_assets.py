import shutil
import unittest
import uuid
from pathlib import Path

from package_assets import CHECKS, inventory, verify_layout


class PackageCompletionTests(unittest.TestCase):
    def setUp(self):
        self.publish = Path("out") / ("s7-package-test-" + uuid.uuid4().hex)
        self.publish.mkdir(parents=True)
        self.addCleanup(shutil.rmtree, self.publish)
        self.add_files(
            "Spike.S7.Combined", "QuickJS-NOTICE.md", "licenses/tree-sitter.txt",
            "licenses/tree-sitter-bash.txt", "licenses/tree-sitter-powershell.txt",
            "licenses/quickjs.txt", "libe_sqlite3.so"
        )

    def add_files(self, *files):
        for name in files:
            path = self.publish / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(b"asset")

    def report(self):
        files = inventory(self.publish)
        return {
            "entryPoint": "Spike.S7.Combined",
            "entryPointBytes": 5,
            "publishBytesExcludingDebugSymbols": sum(file["bytes"] for file in files),
            "files": files,
            "checks": CHECKS,
        }

    def test_requires_linked_asset_smoke_even_with_all_aot_files(self):
        layout = self.report()
        verify_layout(self.publish, "linux-x64", "aot", layout)
        layout["checks"] = CHECKS[:-1]
        with self.assertRaisesRegex(ValueError, "asset smoke"):
            verify_layout(self.publish, "linux-x64", "aot", layout)

    def test_matching_inventory_and_total_do_not_excuse_missing_r2r_sidecar(self):
        self.add_files("libs8_tree_sitter.so", "libs9_quickjs.so")
        verify_layout(self.publish, "linux-x64", "r2r", self.report())
        (self.publish / "libs9_quickjs.so").unlink()
        with self.assertRaisesRegex(ValueError, "missing.*libs9_quickjs"):
            verify_layout(self.publish, "linux-x64", "r2r", self.report())

    def test_rejects_inventory_and_total_that_ignore_present_license(self):
        layout = self.report()
        layout["files"] = [file for file in layout["files"] if file["path"] != "licenses/quickjs.txt"]
        layout["publishBytesExcludingDebugSymbols"] -= 5
        with self.assertRaisesRegex(ValueError, "inventory does not match"):
            verify_layout(self.publish, "linux-x64", "aot", layout)

    def test_rejects_incorrect_total_even_with_complete_inventory(self):
        layout = self.report()
        layout["publishBytesExcludingDebugSymbols"] -= 5
        with self.assertRaisesRegex(ValueError, "total does not equal"):
            verify_layout(self.publish, "linux-x64", "aot", layout)
