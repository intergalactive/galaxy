import hashlib
import json
import os
from pathlib import Path
import shutil
import unittest
from unittest.mock import patch
import uuid

from measure import main, prepare_output, publish_completion, verify_aot_manifest


class EvidenceTests(unittest.TestCase):
    def setUp(self):
        self.root = Path("out") / ("s7-evidence-test-" + uuid.uuid4().hex)
        self.root.mkdir(parents=True)
        self.addCleanup(shutil.rmtree, self.root)

    def test_rerun_cannot_modify_previous_evidence_even_without_build_directory(self):
        (self.root / "completion.json").write_bytes(b"previous completion")
        (self.root / "aot-report.json").write_bytes(b"previous report")
        with patch("measure.run") as run:
            with self.assertRaisesRegex(ValueError, "evidence directory must be empty"):
                main(["--rid", "linux-x64", "--output", str(self.root)])
            run.assert_not_called()
        self.assertEqual((self.root / "completion.json").read_bytes(), b"previous completion")
        self.assertEqual((self.root / "aot-report.json").read_bytes(), b"previous report")
        self.assertFalse((self.root / "build").exists())

    def test_failed_rename_leaves_no_completion_marker_and_checksums_are_ready(self):
        output = self.root / "fresh"
        prepare_output(output)
        report = output / "aot-report.json"
        report.write_bytes(b"report")
        target = output / "completion.json"

        def fail_rename(source, destination):
            self.assertEqual(destination, target)
            self.assertFalse(target.exists())
            checksums = (output / "SHA256SUMS").read_text().splitlines()
            self.assertIn(f"{hashlib.sha256(report.read_bytes()).hexdigest()}  aot-report.json", checksums)
            self.assertIn(f"{hashlib.sha256(source.read_bytes()).hexdigest()}  completion.json", checksums)
            raise OSError("rename failed")

        with patch.object(Path, "replace", autospec=True, side_effect=fail_rename):
            with self.assertRaisesRegex(OSError, "rename failed"):
                publish_completion(output, {"rid": "linux-x64"}, [report.name])
        self.assertFalse(target.exists())

    def test_benchmark_rejects_unverified_native_aot_without_running_it(self):
        publish = self.root / "handoff"
        (publish / "aot").mkdir(parents=True)
        exe_name = "Spike.S7.Combined.exe" if os.name == "nt" else "Spike.S7.Combined"
        executable = publish / "aot" / exe_name
        executable.write_bytes(b"current binary")
        manifest_path = publish / "aot-manifest.json"
        commit, rid = "1" * 40, "linux-x64"
        manifest = {
            "commit": commit,
            "rid": rid,
            "form": "aot",
            "executableSha256": hashlib.sha256(executable.read_bytes()).hexdigest(),
        }
        manifest_path.write_text(json.dumps(manifest), encoding="utf-8")
        self.assertEqual(verify_aot_manifest(publish, executable, commit, rid), manifest_path.read_bytes())

        for field, value in {
            "commit": "2" * 40, "rid": "linux-arm64", "form": "r2r", "executableSha256": "0" * 64,
        }.items():
            with self.subTest(field=field):
                manifest_path.write_text(json.dumps(manifest | {field: value}), encoding="utf-8")
                output = self.root / field
                with patch.dict(os.environ, {"GITHUB_SHA": commit}), patch("measure.run"), patch("measure.smoke") as smoke:
                    with self.assertRaisesRegex(ValueError, field):
                        main(["--rid", rid, "--output", str(output), "--reuse-aot", str(publish)])
                    smoke.assert_not_called()
                gap = json.loads((output / "aot-gap.json").read_text())
                self.assertEqual(gap["stage"], "provenance")
                self.assertFalse((output / "completion.json").exists())
