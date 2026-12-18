import shutil
import stat
import unittest
import uuid
from pathlib import Path
from unittest.mock import patch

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

    def test_inventory_rejects_directory_and_file_symlinks_even_in_debug_paths(self):
        for directory_link, link_name, target_name in (
            (True, "linked.dSYM", "licenses"),
            (False, "linked.pdb", "QuickJS-NOTICE.md"),
        ):
            with self.subTest(link=link_name):
                link = self.publish / link_name
                try:
                    link.symlink_to((self.publish / target_name).resolve(), target_is_directory=directory_link)
                except (OSError, NotImplementedError) as err:
                    self.skipTest(f"Symlink creation unavailable: {err}")
                try:
                    with patch("package_assets.hashlib.file_digest", side_effect=AssertionError("Hashed before checking for links")):
                        for include_debug in (False, True):
                            with self.assertRaisesRegex(ValueError, f"Symlinks and reparse points.*{link_name}"):
                                inventory(self.publish, include_debug=include_debug)
                finally:
                    link.unlink()

    def test_inventory_rejects_windows_reparse_attribute_on_directory(self):
        junction = self.publish / "licenses"
        with patch("package_assets.os") as windows, patch("package_assets._get_file_attributes", create=True) as attributes:
            windows.name = "nt"
            attributes.side_effect = lambda path: stat.FILE_ATTRIBUTE_REPARSE_POINT if path == str(junction) else 0
            with self.assertRaisesRegex(ValueError, "Symlinks and reparse points.*licenses"):
                inventory(self.publish)
