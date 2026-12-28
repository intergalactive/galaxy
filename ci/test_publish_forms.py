import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tarfile
from tempfile import TemporaryDirectory
import unittest

from ci_metrics import phase_sequence, read_phases
from checkpoint_p02 import RIDS
from classify_changes import select_rids
from verify_publish_artifacts import verify
from verify_test_tiers import PR_FILTERS, SECONDARY_FILTER


ROOT = Path(__file__).resolve().parents[1]
BINARIES = ("galaxy-runtime", "galaxy", "IdentityProbe")
DOTNET = r"""#!/usr/bin/env python3
import json
import os
from pathlib import Path
import sys

cmd, *args = sys.argv[1:]
if cmd == "msbuild":
    print(os.environ["TARGET_RID"] if "-getProperty:NETCoreSdkRuntimeIdentifier" in args else "1.0.0")
elif cmd == "build":
    Path("build-commit.txt").write_text(next(a.split("=", 1)[1] for a in args if a.startswith("-p:GalaxyGitCommit=")))
elif cmd == "test":
    Path("test-args.json").write_text(json.dumps(args))
    Path("test-commit.txt").write_text(os.environ.get("GalaxyGitCommit") or os.environ.get("GITHUB_SHA") or "")
    result = Path("test/Fake/TestResults/report.trx")
    result.parent.mkdir(parents=True, exist_ok=True)
    result.write_text("<TestRun/>")
elif cmd == "publish":
    rid = os.environ["TARGET_RID"]
    form = "aot" if "-p:PublishAot=true" in args else "r2r"
    assert (form == "r2r") == ("-p:PublishReadyToRun=true" in args)
    binary = Path(args[0].replace("\\", "/")).stem
    binary = "galaxy" if binary == "Galaxy.Cli" else binary
    dest = Path(args[args.index("-o") + 1])
    dest.mkdir(parents=True, exist_ok=True)
    if binary == "ConnectionTokenProbe":
        assert form == "aot" and "-p:TrimMode=full" in args
        probe = dest / binary
        probe.write_text('#!/bin/sh\nprintf "fixture connection probe: %s\\n" "$1"\n')
        probe.chmod(0o755)
        sys.exit(0)
    assert "-p:GalaxyTestHooks=true" not in args, "The product leg must not build the test-hook binary"
    with open("published.log", "a") as log:
        print(f"{binary}/{form}", file=log)
    expected = {"organizationName": "intergalactive", "packageName": "Galaxy", "versionPrefix": "1.0.0",
                "version": "1.0.0", "commit": os.environ["EXPECTED_SHA"], "rid": rid, "buildForm": form,
                "ciRunId": "fixture"}
    if os.environ.get("BAD_IDENTITY") == form and binary == "IdentityProbe":
        expected["buildForm"] = "jit"
    exe = dest / (binary + (".exe" if rid.startswith("win-") else ""))
    exe.write_text("#!/usr/bin/env python3\nimport sys\n"
                   f"if '--build-identity' in sys.argv or ({binary!r} == 'IdentityProbe' and len(sys.argv) == 1):\n"
                   f"    print({json.dumps(json.dumps(expected))})\n"
                   f"elif {binary!r} == 'galaxy-runtime':\n"
                   "    print('galaxy-runtime: --data-dir is required', file=sys.stderr)\n"
                   "    sys.exit(1)\n")
    exe.chmod(0o755)
    if binary == "galaxy-runtime":
        sidecar = ("galaxy_ecma_regex.dll" if rid.startswith("win-") else
                   "libgalaxy_ecma_regex.dylib" if rid.startswith("osx-") else "libgalaxy_ecma_regex.so")
        for name in ("QuickJS-LICENSE.txt", "UNICODE-LICENSE.txt"):
            (dest / name).write_text(name)
        if form == "r2r" and not os.environ.get("MISSING_SIDECAR"):
            (dest / sidecar).write_text(sidecar)
"""

PS_AUTH = """$PSStyle.OutputRendering = 'PlainText'
function Get-AuthenticodeSignature([string]$FilePath) {
    if (-not (Test-Path -LiteralPath $FilePath -PathType Leaf)) { throw "missing signature input" }
    return [pscustomobject]@{ Status = $(if ($env:BAD_SIGNATURE) { 'Valid' } else { 'NotSigned' }) }
}
& $env:PRODUCT_PUBLISH_SCRIPT
"""


@unittest.skipUnless(os.name != "nt" and shutil.which("bash"), "Unix command fixtures unavailable")
class PublishTests(unittest.TestCase):
    def setUp(self):
        area = ROOT / "artifacts"
        area.mkdir(exist_ok=True)
        self.work = Path(self.enterContext(TemporaryDirectory(prefix="publish-fixture-", dir=area)))
        self.tool("dotnet", DOTNET)
        self.tool("uname", '#!/bin/sh\nprintf "%s\\n" "$FIXTURE_OS"\n')
        self.tool("codesign", '#!/bin/sh\nif [ -n "$BAD_SIGNATURE" ]; then echo Authority=fixture; fi\n'
                             'echo Signature=adhoc\necho "TeamIdentifier=not set"\n')
        (self.work / "version.props").write_text("<Project>\n<PropertyGroup>\n"
                                                "<VersionPrefix>1.0.0</VersionPrefix>\n"
                                                "</PropertyGroup>\n</Project>\n")
        (self.work / "NOTICE").write_text("fixture notices")
        (self.work / "test/Fake").mkdir(parents=True)
        (self.work / "docs/licenses").mkdir(parents=True)
        (self.work / "docs/licenses/dependency.txt").write_text("fixture license")
        (self.work / "ci").mkdir()
        (self.work / "ci/verify-startup-environment.py").write_text(
            "from pathlib import Path\nimport sys\n"
            "assert len(sys.argv) == 3 and sys.argv[1] == 'product' and Path(sys.argv[2]).is_file()\n"
            "Path('product-smoke.log').write_text(sys.argv[2])\n")
        (self.work / "ci/verify_test_tiers.py").write_text(
            "import os\nfrom pathlib import Path\nimport sys\n"
            "if os.environ.get('BAD_TIER_PARITY'):\n"
            "    sys.exit('unmatched discovery')\n"
            "if '--secondary-filter' in sys.argv:\n"
            f"    print({SECONDARY_FILTER!r})\n"
            "elif '--pr-filter' in sys.argv:\n"
            f"    print({PR_FILTERS!r}[sys.argv[-1]])\n"
            "else:\n"
            "    Path('tier-parity.log').write_text('checked')\n")

    def tool(self, name, content):
        tool = self.work / name
        tool.write_text(content)
        tool.chmod(0o755)

    def run_publish(self, rid, forms=None, probe="false", **options):
        env = {key: value for key, value in os.environ.items()
               if key not in ("RUN_PUBLISH_AOT", "RUN_PUBLISH_R2R", "RUN_PUBLISH", "RUN_CONNECTION_TOKEN_PROBE",
                              "CI_CLEAN_BUILD_TIER", "CI_TEST_EXECUTION_TIER", "Version", "GalaxyVersionSuffix")}
        env.update(TARGET_RID=rid, RUNNER_MODE="native", CI_RUN_ID="fixture", CI_METRICS="1",
                   EXPECTED_SHA=subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=ROOT, text=True).strip(),
                   PATH=f"{self.work}{os.pathsep}{os.environ['PATH']}",
                   FIXTURE_OS="Darwin" if rid.startswith("osx-") else "Linux", **options)
        if probe is not None:
            env["RUN_CONNECTION_TOKEN_PROBE"] = probe
        if forms is not None:
            for form in ("aot", "r2r"):
                env[f"RUN_PUBLISH_{form.upper()}"] = str(form in forms).lower()
        if rid.startswith("win-"):
            runner = "pwsh"
            wrapper = self.work / "publish-fixture.ps1"
            wrapper.write_text(PS_AUTH)
            env["PRODUCT_PUBLISH_SCRIPT"] = str(ROOT / "ci/publish-and-verify.ps1")
            command = [runner, "-NoProfile", "-File", wrapper]
        else:
            command = ["bash", ROOT / "ci/publish-and-verify.sh"]
        (self.work / "published.log").unlink(missing_ok=True)
        return subprocess.run(command, cwd=self.work, env=env, text=True, capture_output=True, timeout=30)

    def test_dispatch_build_and_test_use_checkout_sha_not_dispatch_sha(self):
        sample = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=ROOT, text=True).strip()
        rids = ["linux-x64", "osx-arm64"]
        if shutil.which("pwsh"):
            rids.append("win-x64")
        for rid in rids:
            with self.subTest(rid=rid):
                for name in ("build-commit.txt", "test-commit.txt"):
                    (self.work / name).unlink(missing_ok=True)
                result = self.run_publish(rid, forms=(), GITHUB_SHA="0" * 40)
                self.assertEqual(0, result.returncode, result.stdout + result.stderr)
                self.assertEqual(sample, (self.work / "build-commit.txt").read_text())
                self.assertEqual(sample, (self.work / "test-commit.txt").read_text())

    def check_package(self, rid, expected_forms, **options):
        result = self.run_publish(rid, **options)
        self.assertEqual(0, result.returncode, result.stdout + result.stderr)
        log = self.work / "published.log"
        self.assertEqual([f"{binary}/{form}" for binary in BINARIES for form in expected_forms],
                         log.read_text().splitlines() if log.exists() else [])
        output = self.work / "artifacts/bin" / rid
        if not expected_forms:
            self.assertFalse(output.exists())
        else:
            self.assertEqual(set(expected_forms), {p.name for p in output.iterdir() if p.is_dir()})
        for form in expected_forms:
            notices = {"NOTICE", "QuickJS-LICENSE.txt", "UNICODE-LICENSE.txt", "docs/licenses/dependency.txt"}
            self.assertTrue(all((output / form / notice).is_file() for notice in notices))
            if not rid.startswith("win-"):
                with tarfile.open(output / f"galaxy-{rid}-{form}.tar.gz") as tar:
                    self.assertTrue(tar.getmember(f"./galaxy-{rid}-{form}").mode & 0o111)
            else:
                self.assertIn(f"galaxy-{rid}-{form}.exe -> NotSigned", result.stdout)
        if not rid.startswith("win-") and output.exists():
            self.assertEqual(set(expected_forms), {p.name.removesuffix(".tar.gz").rsplit("-", 1)[1]
                                                   for p in output.glob("*.tar.gz")})
        report = read_phases(self.work / "artifacts/ci-metrics/phases.jsonl",
                             phase_sequence(rid, True, expected_forms, False))
        self.assertTrue(report["complete"], report)

    def test_unix_selection_stages_only_selected_verified_archives(self):
        for rid in ("linux-x64", "linux-arm64", "linux-musl-x64", "linux-musl-arm64", "osx-arm64"):
            with self.subTest(rid=rid):
                self.check_package(rid, ("aot", "r2r"))
                for selected in (("aot",), ("r2r",), ()):
                    self.check_package(rid, selected, forms=selected)

    def test_unset_probe_flag_follows_legacy_publish_setting_not_form_overrides(self):
        for legacy in (None, "true", "false"):
            with self.subTest(legacy=legacy):
                options = {} if legacy is None else {"RUN_PUBLISH": legacy}
                result = self.run_publish("linux-x64", forms=(), probe=None, **options)
                self.assertEqual(0, result.returncode, result.stdout + result.stderr)
                marker = "fixture connection probe: "
                expected = [] if legacy == "false" else ["cold", "warm", "warm-managed-only"]
                self.assertEqual(expected, [line.removeprefix(marker) for line in result.stdout.splitlines()
                                            if line.startswith(marker)])
                self.assertFalse((self.work / "published.log").exists())
                self.assertFalse((self.work / "artifacts/bin/linux-x64").exists())

    def test_linux_aot_keeps_the_shipped_binary_smoke(self):
        self.check_package("linux-x64", ("aot",), forms=("aot",))
        self.assertEqual("artifacts/bin/linux-x64/aot/galaxy-runtime-linux-x64-aot",
                         (self.work / "product-smoke.log").read_text())

    def test_macos_aot_only_preserves_the_full_trim_probe(self):
        rid = "osx-arm64"
        result = self.run_publish(rid, forms=("aot",), probe="true")
        self.assertEqual(0, result.returncode, result.stdout + result.stderr)
        marker = "fixture connection probe: "
        self.assertEqual(["cold", "warm", "warm-managed-only"],
                         [line.removeprefix(marker) for line in result.stdout.splitlines()
                          if line.startswith(marker)])
        self.assertEqual([f"galaxy-{rid}-aot.tar.gz"],
                         [p.name for p in (self.work / "artifacts/bin" / rid).glob("*.tar.gz")])
        phases = read_phases(self.work / "artifacts/ci-metrics/phases.jsonl",
                             phase_sequence(rid, True, ("aot",), True))
        self.assertTrue(phases["complete"], phases)

    def test_archive_inventory_rejects_missing_or_unselected_forms(self):
        rid = "osx-arm64"
        self.check_package(rid, ("aot",), forms=("aot",))
        root = self.work / "artifacts/bin" / rid
        verify(root, rid, ("aot",))
        with self.assertRaisesRegex(ValueError, "missing"):
            verify(root, rid, ("aot", "r2r"))
        self.check_package(rid, ("aot", "r2r"))
        with self.assertRaisesRegex(ValueError, "unexpected"):
            verify(root, rid, ("aot",))

    def test_windows_inventory_rejects_empty_or_unselected_form_directory(self):
        rid = "win-arm64"
        root = self.work / "artifacts/bin" / rid
        (root / "aot").mkdir(parents=True)
        for binary in BINARIES:
            (root / "aot" / f"{binary}-{rid}-aot.exe").touch()
        verify(root, rid, ("aot",))
        (root / "r2r").mkdir()
        with self.assertRaisesRegex(ValueError, "missing executables"):
            verify(root, rid, ("aot", "r2r"))
        with self.assertRaisesRegex(ValueError, "unexpected"):
            verify(root, rid, ("aot",))

    def test_workflow_macos_policy_keeps_both_forms_except_eligible_prs(self):
        risky_rids = select_rids(["ci/publish-and-verify.sh"], [])
        self.assertEqual(RIDS, risky_rids)
        risk_reason = "pr-verified-full" if risky_rids == RIDS else "pr-verified-reduced"
        for event, rid, reason, enabled, deferred in (
            ("pull_request", "osx-arm64", "pr-verified-reduced", "true", True),
            ("pull_request", "osx-arm64", "pr-verified-reduced", "", False),
            ("pull_request", "osx-arm64", "pr-verified-reduced", "false", False),
            ("pull_request", "osx-arm64", "pr-verified-full", "true", False),
            ("pull_request", "osx-arm64", "pr-fallback", "true", False),
            ("pull_request", "osx-arm64", risk_reason, "true", False),
            ("push", "osx-arm64", "push", "true", False),
            ("schedule", "osx-arm64", "schedule", "true", False),
            ("merge_group", "osx-arm64", "merge_group", "true", False),
            ("pull_request", "linux-x64", "pr-verified-reduced", "true", False),
            ("pull_request", "win-x64", "pr-verified-reduced", "true", False),
        ):
            with self.subTest(event=event, rid=rid, reason=reason, enabled=enabled):
                output = self.work / "github-output"
                output.write_text("")
                subprocess.run([sys.executable, ROOT / "ci/publish_policy.py"], check=True, env={
                    **os.environ, "GITHUB_EVENT_NAME": event, "SELECTED_RIDS": json.dumps([rid]), "PLAN_REASON": reason,
                    "ALLOW_MACOS_R2R_DEFERRAL": enabled, "GITHUB_OUTPUT": str(output),
                }, timeout=10)
                self.assertEqual("deferred_rid=osx-arm64\n" if deferred else "deferred_rid=\n", output.read_text())

    def check_clean_build_test_selection(self, rid, tier, filtered):
        parity = self.work / "tier-parity.log"
        parity.unlink(missing_ok=True)
        options = {} if tier is None else {"CI_CLEAN_BUILD_TIER": tier}
        self.check_package(rid, (), forms=(), **options)
        args = json.loads((self.work / "test-args.json").read_text())
        self.assertEqual(filtered, "--filter" in args)
        if filtered:
            self.assertEqual(SECONDARY_FILTER, args[args.index("--filter") + 1])
        self.assertEqual(tier in ("linux-proof", "secondary"), parity.exists())

    def test_unix_linux_proof_runs_all_tests_but_secondary_applies_reviewed_filter(self):
        for rid, tier in (("linux-x64", "full"), ("linux-x64", "linux-proof"),
                          ("linux-musl-arm64", "secondary")):
            with self.subTest(rid=rid, tier=tier):
                self.check_clean_build_test_selection(rid, tier, tier == "secondary")

    def test_pr_secondary_legs_use_the_composed_filter_without_changing_clean_build_policy(self):
        rids = ["linux-musl-arm64"] + (["win-x64"] if shutil.which("pwsh") else [])
        for rid in rids:
            for clean in ("full", "secondary"):
                with self.subTest(rid=rid, clean=clean):
                    tier = "pr-per-rid-secondary" if clean == "secondary" else "pr-per-rid"
                    self.check_package(rid, (), forms=(), CI_CLEAN_BUILD_TIER=clean, CI_TEST_EXECUTION_TIER=tier)
                    args = json.loads((self.work / "test-args.json").read_text())
                    self.assertEqual(PR_FILTERS[tier], args[args.index("--filter") + 1])

    @unittest.skipUnless(shutil.which("pwsh"), "PowerShell unavailable")
    def test_windows_runs_full_by_default_and_applies_reviewed_filter_on_secondary(self):
        self.check_clean_build_test_selection("win-x64", None, False)
        self.check_clean_build_test_selection("win-x64", "secondary", True)

    def test_failed_parity_stops_secondary_before_test_execution(self):
        rids = ["linux-musl-arm64"]
        if shutil.which("pwsh"):
            rids.append("win-x64")
        for rid in rids:
            with self.subTest(rid=rid):
                result = self.run_publish(rid, forms=(), CI_CLEAN_BUILD_TIER="secondary", BAD_TIER_PARITY="1")
                self.assertNotEqual(0, result.returncode)
                self.assertIn("unmatched discovery", result.stderr)
                self.assertFalse((self.work / "test-args.json").exists())

    @unittest.skipUnless(shutil.which("pwsh"), "PowerShell unavailable")
    def test_windows_selection_stages_and_sign_checks_only_selected_executables(self):
        for rid in ("win-x64", "win-arm64"):
            with self.subTest(rid=rid):
                self.check_package(rid, ("aot", "r2r"))
                for selected in (("aot",), ("r2r",), ()):
                    self.check_package(rid, selected, forms=selected)

    def test_selected_identity_sidecar_or_macos_signature_failure_is_fatal(self):
        for rid, selected, options, diagnostic in (
            ("linux-x64", ("aot",), {"BAD_IDENTITY": "aot"}, "identity mismatch"),
            ("linux-musl-arm64", ("r2r",), {"MISSING_SIDECAR": "true"}, "libgalaxy_ecma_regex.so"),
            ("osx-arm64", ("aot",), {"BAD_SIGNATURE": "true"}, "must not carry an OS/Developer Authority"),
        ):
            with self.subTest(rid=rid, options=options):
                result = self.run_publish(rid, selected, **options)
                self.assertNotEqual(0, result.returncode, result.stdout)
                self.assertIn(diagnostic, result.stderr)
                self.assertFalse(list((self.work / "artifacts/bin" / rid).glob("*.tar.gz")))

    @unittest.skipUnless(shutil.which("pwsh"), "PowerShell unavailable")
    def test_selected_windows_signature_or_identity_failure_is_fatal(self):
        for form, options, diagnostic in (
            ("aot", {"BAD_SIGNATURE": "true"}, "Expected Authenticode status NotSigned"),
            ("r2r", {"BAD_IDENTITY": "r2r"}, "buildForm mismatch"),
        ):
            with self.subTest(form=form):
                result = self.run_publish("win-arm64", (form,), **options)
                self.assertNotEqual(0, result.returncode, result.stdout)
                self.assertIn(diagnostic, result.stderr)
