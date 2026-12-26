from hashlib import sha512
import io
import os
from pathlib import Path
import re
import shutil
import subprocess
import tarfile
from tempfile import TemporaryDirectory
import unittest


ROOT = Path(__file__).resolve().parents[1]

DOTNET = """#!/usr/bin/env bash
printf '%s\\n' "$@" >> "$FIXTURE/invocations"
case "$1" in
    --version) echo "${FIXTURE_VERSION}" ;;
    --info) printf 'Runtime Environment:\\n RID: %s\\n' "$FIXTURE_RID" ;;
    *) exit 1 ;;
esac
"""

DOWNLOAD = """#!/usr/bin/env bash
printf '%s\\n' "$@" > "$FIXTURE/download"
if [[ "$SCENARIO" == download-failure ]]; then exit 22; fi
while [[ "$1" != --output ]]; do shift; done
case "$SCENARIO" in
    empty) : > "$2" ;;
    swapped) cp "$FIXTURE/dotnet-sdk-11.0.101-linux-musl-x64.tar.gz" "$2" ;;
    *) cp "$FIXTURE/${3##*/}" "$2" ;;
esac
"""


@unittest.skipUnless(os.name != "nt" and all(shutil.which(tool) for tool in ("bash", "timeout", "sha512sum", "tar")),
                     "Unix installer fixture unavailable")
class MuslInstallerTests(unittest.TestCase):
    def setUp(self):
        scratch = ROOT / "artifacts"
        scratch.mkdir(exist_ok=True)
        temporary = TemporaryDirectory(dir=scratch)
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        curl = self.root / "curl"
        curl.write_text(DOWNLOAD)
        curl.chmod(0o755)
        self.install_dir = self.root / "sdk"
        self.helper = self.root / "install.sh"
        self.source = (ROOT / "ci/install-musl-sdk.sh").read_text()

    def prepare_fixture(self, scenario):
        hashes = []
        for arch in ("x64", "arm64"):
            archive = self.root / f"dotnet-sdk-11.0.101-linux-musl-{arch}.tar.gz"
            if scenario == "invalid-archive":
                archive.write_bytes(b"Not a gzip archive")
            else:
                data = (DOTNET + f"# SDK fixture for {arch}\n").encode()
                binary = tarfile.TarInfo("dotnet")
                binary.mode, binary.size = 0o755, len(data)
                with tarfile.open(archive, "w:gz") as tar:
                    tar.addfile(binary, io.BytesIO(data))
            hashes.append(sha512(archive.read_bytes()).hexdigest())
        digests = iter(hashes)
        helper, replaced = re.subn(r"(?<=checksum=)[a-f0-9]{128}", lambda _: next(digests), self.source)
        self.assertEqual(2, replaced)
        self.helper.write_text(helper)

    def install(self, scenario="success", rid="linux-musl-arm64", version="11.0.101", actual_rid=None):
        self.install_dir.mkdir(exist_ok=True)
        self.prepare_fixture(scenario)
        (self.root / "invocations").unlink(missing_ok=True)
        env = dict(os.environ, PATH=f"{self.root}:{os.environ['PATH']}", FIXTURE=str(self.root),
                   SCENARIO=scenario, FIXTURE_VERSION=version, FIXTURE_RID=actual_rid or rid)
        result = subprocess.run(["bash", self.helper, "11.0.101", rid, self.install_dir],
                                cwd=ROOT, env=env, text=True, capture_output=True, timeout=10)
        self.assertFalse((self.install_dir / ".galaxy-sdk-download").exists())
        return result

    def test_failed_empty_or_wrong_architecture_download_never_extracts_or_executes(self):
        for scenario, diagnostic in (("download-failure", "download failed after retries"),
                                     ("empty", "SDK archive is empty"),
                                     ("swapped", "SDK archive SHA-512 mismatch for linux-musl-arm64")):
            with self.subTest(scenario=scenario):
                result = self.install(scenario)
                self.assertNotEqual(0, result.returncode)
                self.assertIn(diagnostic, result.stderr)
                self.assertFalse((self.install_dir / "dotnet").exists())
                self.assertFalse((self.root / "invocations").exists())
                args = (self.root / "download").read_text().splitlines()
                for flag in ("--fail", "--retry", "--retry-delay", "--retry-max-time", "--max-time"):
                    self.assertIn(flag, args)

    def test_installer_failure_or_wrong_sdk_and_rid_fail_fast(self):
        for options, diagnostic in (
            ({"scenario": "invalid-archive"}, "extraction failed for linux-musl-arm64"),
            ({"version": "11.0.102"}, "expected SDK 11.0.101, got 11.0.102"),
            ({"actual_rid": "linux-arm64"}, "expected runtime RID linux-musl-arm64, got linux-arm64"),
        ):
            with self.subTest(options=options):
                result = self.install(**options)
                self.assertNotEqual(0, result.returncode)
                self.assertIn(diagnostic, result.stderr)

    def test_passes_exact_version_and_correct_musl_architecture(self):
        for arch in ("x64", "arm64"):
            with self.subTest(arch=arch):
                rid = f"linux-musl-{arch}"
                result = self.install(rid=rid)
                self.assertEqual(0, result.returncode, result.stderr)
                self.assertIn(f"RID: {rid}", result.stdout)
                self.assertEqual(["--version", "--info"], (self.root / "invocations").read_text().splitlines())
                url = (self.root / "download").read_text().splitlines()[-1]
                self.assertEqual(f"https://builds.dotnet.microsoft.com/dotnet/Sdk/11.0.101/dotnet-sdk-11.0.101-{rid}.tar.gz",
                                 url)
