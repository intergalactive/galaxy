import copy
from datetime import date
import json
import os
from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory
from textwrap import dedent
import unittest
from unittest.mock import patch

from checkpoint_p02 import RIDS
from compare_component_shadow import (PLAN_ARTIFACT, REPORT_STEPS, SELECTION_FIELDS, attempt_jobs, collect_attempt,
                                      compare, compare_publish_coverage, recent_evidence, summarize)
from component_shadow import (BROAD_CANDIDATE, GRAPH_VERSION, POLICY as DIGEST_INPUTS, PR_PUBLISH_RIDS, PROJECT_GRAPH, PROMPT_COVERAGE,
                              PROMPT_RID_REASON, PROMPT_SPEC_TABLE, RID_DEFINITION, ROOT,
                              broad_platform_risk, candidate, check_fingerprint, existing_coverage, expected_reports, fingerprint, full,
                              graph_changed, main, plan, platform_risk, prompt_inputs_safe, prompt_omissions,
                              recorded_imports)


GRAPH = json.loads((ROOT / "ci/project-graph.json").read_text())
POLICY = json.loads((ROOT / "ci/component-map.json").read_text())
SDK_ERROR = "src/Galaxy.Sdk/Errors/GalaxyErrors.gs"
PROMPT_ASSEMBLER = "src/Galaxy.Runtime.Core/Prompts/SystemPromptAssembler.gs"
PROMPT_TEST = "test/Galaxy.Base.Tests/SystemPromptAssemblerTests.gs"


def fixture_git(root, *args):
    return subprocess.check_output(["git", "-C", root, *args], text=True).strip()


def fixture_commit(root):
    fixture_git(root, "add", ".")
    fixture_git(root, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
                "-c", "commit.gpgsign=false", "commit", "-qm", "fixture")
    return fixture_git(root, "rev-parse", "HEAD")


class SelectionTests(unittest.TestCase):
    def select(self, paths, labels=(), risk=False, event="pull_request"):
        return candidate(GRAPH, POLICY, paths, labels, lambda _: risk, event)

    def test_sdk_pilot_selects_reverse_consumers_and_forward_build_prerequisites(self):
        chosen = self.select([SDK_ERROR], ["ci:win-arm64"])
        self.assertEqual("reviewed-pilot", chosen["reason"])
        self.assertEqual(["linux-x64", "linux-musl-arm64", "win-x64", "win-arm64"], chosen["rids"])
        self.assertIn("Galaxy.Sdk.Tests", chosen["suites"])
        self.assertEqual("reverse-dependent", chosen["components"]["test/Fixtures/DotnetDriver/DotnetDriver.gsproj"])
        self.assertEqual("build-prerequisite", chosen["components"]["tools/Galaxy.SchemaGen/Galaxy.SchemaGen.gsproj"])
        self.assertEqual("full", chosen["compile"])
        self.assertTrue(chosen["wire"])
        self.assertEqual(dict.fromkeys(("linux-x64", "linux-musl-arm64", "win-x64"), ["aot"]),
                         chosen["publish"])

    def test_nonreference_inputs_unknowns_and_platform_risk_never_narrow(self):
        for path in ("docs/sdk/connections.md", "docs/runtime/new.gs", "src/Shared/JsonStringCodeUnits.gs",
                     "test/Galaxy.Base.Tests/Protocol/FramingCodecTests.gs", "src/Galaxy.Contracts/Generated/out.gs",
                     "test/Fixtures/Surprise/new.gs", "src/Added/Added.gsproj", "conformance/vectors/example.json"):
            with self.subTest(path=path):
                self.assertEqual(list(RIDS), self.select([SDK_ERROR, path])["rids"])
        self.assertEqual(list(RIDS), self.select([SDK_ERROR], risk=True)["rids"])
        self.assertEqual(list(RIDS), self.select([SDK_ERROR], ["ci:full"])["rids"])
        self.assertEqual(list(RIDS), self.select([SDK_ERROR], event="merge_group")["rids"])
        self.assertEqual([], self.select(["docs/adr/example.md"])["rids"])

    def test_risky_fallback_keeps_all_rids_wire_and_native_aot_on_pr_publish_rids(self):
        for path in (".github/workflows/schema-recheck.yml", "global.json", "src/Galaxy.Base/IO/Atomics.gs"):
            with self.subTest(path=path):
                result = self.select([path])
                self.assertTrue(result["wire"])
                self.assertEqual(list(RIDS), result["rids"])
                self.assertEqual(dict.fromkeys(PR_PUBLISH_RIDS, ["aot"]), result["publish"])
                self.assertEqual(result["catalog_suites"], result["suites"])

    def test_non_pr_plans_keep_both_publish_forms_on_all_rids(self):
        for event in ("push", "merge_group", "schedule", "workflow_dispatch"):
            with self.subTest(event=event):
                result = self.select([SDK_ERROR], event=event)
                self.assertEqual("non-pr", result["reason"])
                self.assertEqual(dict.fromkeys(RIDS, ["aot", "r2r"]), result["publish"])

    def test_rid_definition_changes_both_graph_freshness_and_drift_detection(self):
        (ROOT / "artifacts").mkdir(exist_ok=True)
        with TemporaryDirectory(dir=ROOT / "artifacts") as temp:
            path = Path(temp)
            fixture_git(path, "init", "-q")
            rid = path / RID_DEFINITION
            rid.parent.mkdir()
            rid.write_text('RIDS = ("linux-x64",)\n')
            (path / PROJECT_GRAPH).write_text('{"imports": []}\n')
            base = fixture_commit(path)
            snapshot = fingerprint(path)
            (path / "README.md").write_text("ordinary docs\n")
            docs = fixture_commit(path)
            self.assertFalse(graph_changed(path, base, docs))
            self.assertEqual(snapshot, fingerprint(path))
            rid.write_text('RIDS = ("linux-x64", "win-arm64")\n')
            changed = fixture_commit(path)
            self.assertTrue(graph_changed(path, docs, changed))
            self.assertNotEqual(snapshot, fingerprint(path))
            self.assertIn(RID_DEFINITION, DIGEST_INPUTS)

    def test_old_blob_and_rename_source_keep_platform_risk(self):
        (ROOT / "artifacts").mkdir(exist_ok=True)
        with TemporaryDirectory(dir=ROOT / "artifacts") as temp:
            path = Path(temp)

            def git(*args):
                return subprocess.check_output(["git", "-C", path, *args], text=True).strip()

            def commit():
                git("add", ".")
                git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
                    "-c", "commit.gpgsign=false", "commit", "-qm", "fixture")
                return git("rev-parse", "HEAD")

            git("init", "-q")
            source = path / SDK_ERROR
            source.parent.mkdir(parents=True)
            source.write_text("let platform = \"musl\"\n")
            base = commit()
            source.write_text("let platform = \"portable\"\n")
            head = commit()
            self.assertTrue(platform_risk(path, base, head, [SDK_ERROR]))
            source.rename(path / "Moved.gs")
            changed = git("diff", "--name-only", "--no-renames", head, commit()).splitlines()
            self.assertEqual(list(RIDS), self.select(changed)["rids"])

    def test_stale_graph_records_merge_base_without_reading_pr_diff(self):
        base = "1" * 40
        merge_base = "4" * 40
        with patch("component_shadow.git", side_effect=[merge_base.encode(), base.encode()]) as git, \
             patch("component_shadow.fingerprint", return_value="outdated"):
            result = plan(ROOT, base, "2" * 40, "3" * 40, "pull_request", ["ci:full"])
        self.assertEqual("stale-graph", result["reason"])
        self.assertEqual(merge_base, result["merge_base"])
        self.assertEqual(["ci:full"], result["labels"])
        self.assertEqual(list(RIDS), result["rids"])
        self.assertEqual("stale-graph", result["candidates"][BROAD_CANDIDATE]["reason"])
        self.assertEqual(2, git.call_count)

    def test_broad_candidate_keeps_risky_paths_full_and_tracks_owned_components(self):
        path = "src/Galaxy.Runtime.Core/Agent/Portable.gs"
        globs = json.loads((ROOT / "ci/rid-change-map.json").read_text())["full"]
        def select(paths, *, risk=False, labels=()):
            return candidate(GRAPH, POLICY, paths, labels, lambda _: risk, broad_full=globs)

        self.assertEqual(list(RIDS), self.select([path])["rids"])
        broad = select([path], labels=["ci:osx-arm64"])
        self.assertEqual({"linux-x64", "linux-musl-arm64", "osx-arm64", "win-x64"}, set(broad["rids"]))
        self.assertEqual("changed-input", broad["components"]["src/Galaxy.Runtime.Core/Galaxy.Runtime.Core.gsproj"])
        for paths, risk, reason in (
            ([path], True, "platform-or-full-rid"),
            (["src/Galaxy.Runtime.Core/Hosting/Portable.gs"], False, "full-input"),
            (["src/Galaxy.Runtime.Core/Agent/Linux/Portable.gs"], False, "platform-path"),
            (["src/Unknown/Portable.gs"], False, "unknown-or-ambiguous-owner"),
            ([path, "ci/checkpoint_p02.py"], False, "full-owner:ci"),
            (["tools/NotYetInGraph/Portable.gs"], False, "full-owner:tooling"),
        ):
            with self.subTest(paths=paths, risk=risk):
                result = select(paths, risk=risk)
                self.assertEqual(reason, result["reason"])
                self.assertEqual(list(RIDS), result["rids"])
                if reason.startswith("full-owner:"):
                    self.assertEqual(reason, self.select(paths)["reason"])
        self.assertEqual(BROAD_CANDIDATE, select(["src/Galaxy.Runtime.Core/Agent/TestOsLinuxParser.gs"])["reason"])

    def test_broad_guard_checks_hunks_and_preserves_existing_os_test_gates(self):
        (ROOT / "artifacts").mkdir(exist_ok=True)
        with TemporaryDirectory(dir=ROOT / "artifacts") as temp:
            root = Path(temp)
            fixture_git(root, "init", "-q")
            product = root / "src/Portable.gs"
            test = root / "test/PortableTests.gs"
            product.parent.mkdir()
            test.parent.mkdir()
            portable = 'let path = Path.Combine(root, "input")\n'
            risky = "let isWindows = OperatingSystem.IsWindows()\n"
            product.write_text(risky + portable)
            test.write_text('@Fact\npublic func Portable() { Assert.Equal(1, 2) }\n')
            base = fixture_commit(root)
            product.write_text(risky + portable.replace('"input"', '"new-input"') + "File.ReadAllText(path)\n")
            test.write_text(test.read_text().replace("1, 2", "1, 1"))
            neutral = fixture_commit(root)
            paths = ["src/Portable.gs", "test/PortableTests.gs"]
            self.assertFalse(broad_platform_risk(root, base, neutral, paths))
            self.assertTrue(platform_risk(root, base, neutral, paths))

            for api in ("Path.DirectorySeparatorChar", "File.SetUnixFileMode(path, mode)",
                        "Process.Start(info)", "Socket()", "@DllImport(\"lib\")"):
                with self.subTest(api=api):
                    product.write_text(risky + portable + api + "\n")
                    self.assertTrue(broad_platform_risk(root, neutral, fixture_commit(root), paths))
            product.write_text(portable)
            self.assertTrue(broad_platform_risk(root, neutral, fixture_commit(root), paths))

            test.write_text('@OsFact(TestOs.Linux, "permission semantics")\n'
                            'public func Gated() { Assert.Equal(1, 2) }\n')
            gated = fixture_commit(root)
            test.write_text(test.read_text().replace("1, 2", "1, 1"))
            self.assertTrue(broad_platform_risk(root, gated, fixture_commit(root), ["test/PortableTests.gs"]))

            for gate in ("OperatingSystem.IsMacOS()", "RuntimeInformation.IsOSPlatform(OSPlatform.OSX)",
                         "TestOs . IsCurrent()"):
                with self.subTest(inline_gate=gate):
                    body = f"@Fact\npublic func Gated() {{\n    if !{gate} {{ return }}\n    Probe(1)\n}}\n"
                    test.write_text(body)
                    before = fixture_commit(root)
                    test.write_text(body.replace("Probe(1)", "Probe(2)"))
                    self.assertTrue(broad_platform_risk(root, before, fixture_commit(root), ["test/PortableTests.gs"]))

    def test_broad_guard_checks_added_and_removed_symlink_apis(self):
        (ROOT / "artifacts").mkdir(exist_ok=True)
        with TemporaryDirectory(dir=ROOT / "artifacts") as temp:
            root = Path(temp)
            fixture_git(root, "init", "-q")
            path = "src/Portable.gs"
            source = root / path
            source.parent.mkdir()
            source.write_text("let value = File.ReadAllText(path)\n")
            neutral = fixture_commit(root)
            for api in ("File.CreateSymbolicLink(path, target)", "Directory.CreateSymbolicLink(path, target)",
                        "File.ResolveLinkTarget(path, true)", "DirectoryInfo(path).LinkTarget",
                        "FileAttributes.ReparsePoint", "readlink(path)"):
                with self.subTest(api=api):
                    source.write_text(f"let value = {api}\n")
                    changed = fixture_commit(root)
                    source.write_text("let value = File.ReadAllText(path)\n")
                    reverted = fixture_commit(root)
                    self.assertTrue(broad_platform_risk(root, neutral, changed, [path]))
                    self.assertTrue(broad_platform_risk(root, changed, reverted, [path]))
                    neutral = reverted

    def test_missing_git_identity_is_explicit(self):
        with patch("component_shadow.git", side_effect=subprocess.CalledProcessError(1, "git merge-base")):
            result = plan(ROOT, "1" * 40, "2" * 40, "3" * 40, "pull_request", [])
        self.assertEqual("invalid-or-unavailable-policy", result["reason"])
        self.assertIsNone(result["merge_base"])
        self.assertEqual(list(RIDS), result["rids"])


class GraphFreshnessTests(unittest.TestCase):
    def test_changed_project_reference_requires_regenerated_edges(self):
        (ROOT / "artifacts").mkdir(exist_ok=True)
        with TemporaryDirectory(dir=ROOT / "artifacts") as temp:
            root = Path(temp)
            fixture_git(root, "init", "-q")
            project = root / "App.gsproj"
            project.write_text("<Project />")
            (root / "Lib.gsproj").write_text("<Project />")
            fixture_commit(root)
            snapshot = root / PROJECT_GRAPH
            snapshot.parent.mkdir()
            original = {"version": GRAPH_VERSION, "inputs": fingerprint(root), "imports": [],
                        "projects": {"App.gsproj": [], "Lib.gsproj": []}, "suites": []}
            snapshot.write_text(json.dumps(original, indent=2, sort_keys=True) + "\n")
            base = fixture_commit(root)
            self.assertTrue(check_fingerprint(root))
            project.write_text('<Project><ItemGroup><ProjectReference Include="Lib.gsproj" /></ItemGroup></Project>')
            changed = fixture_commit(root)
            self.assertTrue(graph_changed(root, base, changed))
            self.assertFalse(check_fingerprint(root))

            updated = {**original, "inputs": fingerprint(root)}
            snapshot.write_text(json.dumps(updated, indent=2, sort_keys=True) + "\n")
            self.assertTrue(check_fingerprint(root))
            regenerated = {**updated, "projects": {"App.gsproj": ["Lib.gsproj"], "Lib.gsproj": []}}
            with patch("component_shadow.ROOT", root), patch("sys.argv", ["component_shadow.py", "check"]), \
                    patch("component_shadow.generate", return_value=regenerated), patch("sys.stderr") as stderr:
                with self.assertRaises(SystemExit) as error:
                    main()
                self.assertEqual(1, error.exception.code)
                self.assertIn("component_shadow.py generate", stderr.write.call_args.args[0])
                snapshot.write_text(json.dumps(regenerated, indent=2, sort_keys=True) + "\n")
                main()

    def test_adding_and_removing_project_requires_fresh_snapshot(self):
        (ROOT / "artifacts").mkdir(exist_ok=True)
        with TemporaryDirectory(dir=ROOT / "artifacts") as temp:
            root = Path(temp)
            fixture_git(root, "init", "-q")
            original = root / "App.gsproj"
            original.write_text("<Project />")
            fixture_commit(root)
            snapshot = root / PROJECT_GRAPH
            snapshot.parent.mkdir()
            snapshot.write_text(json.dumps({"version": GRAPH_VERSION, "imports": [], "inputs": fingerprint(root)}))
            base = fixture_commit(root)
            self.assertTrue(check_fingerprint(root))
            added = root / "Lib.gsproj"
            added.write_text("<Project />")
            addition = fixture_commit(root)
            self.assertTrue(graph_changed(root, base, addition))
            self.assertFalse(check_fingerprint(root))
            added.unlink()
            original.unlink()
            removal = fixture_commit(root)
            self.assertTrue(graph_changed(root, addition, removal))
            self.assertFalse(check_fingerprint(root))

    def test_tracked_import_and_new_optional_import_trigger_graph_check(self):
        (ROOT / "artifacts").mkdir(exist_ok=True)
        with TemporaryDirectory(dir=ROOT / "artifacts") as temp:
            root = Path(temp)
            fixture_git(root, "init", "-q")
            imports = ["cfg/ProjectReferences.inc"]
            optional = root / "cfg/OptionalReferences.inc"
            imported = root / imports[0]
            imported.parent.mkdir()
            imported.write_text("<Project />")
            (root / "App.gsproj").write_text('<Project><Import Project="cfg/*.inc" /></Project>')
            fixture_commit(root)
            snapshot = root / PROJECT_GRAPH
            snapshot.parent.mkdir()
            snapshot.write_text(json.dumps({"version": GRAPH_VERSION, "imports": imports,
                                            "inputs": fingerprint(root, imports)}))
            base = fixture_commit(root)
            self.assertTrue(check_fingerprint(root))
            optional.write_text('<?xml version="1.0"?>\n<Project />', encoding="utf-16")
            addition = fixture_commit(root)
            self.assertTrue(check_fingerprint(root))
            self.assertTrue(graph_changed(root, base, addition))
            imported.write_text('<Project><ItemGroup><ProjectReference Include="Lib.gsproj" /></ItemGroup></Project>')
            changed = fixture_commit(root)
            self.assertTrue(graph_changed(root, addition, changed))
            self.assertFalse(check_fingerprint(root))

    def test_unrelated_xml_and_build_directory_files_do_not_stale_the_graph(self):
        (ROOT / "artifacts").mkdir(exist_ok=True)
        with TemporaryDirectory(dir=ROOT / "artifacts") as temp:
            root = Path(temp)
            fixture_git(root, "init", "-q")
            (root / "App.gsproj").write_text("<Project />")
            fixture_commit(root)
            snapshot = root / PROJECT_GRAPH
            snapshot.parent.mkdir()
            snapshot.write_text(json.dumps({"version": GRAPH_VERSION, "imports": [], "inputs": fingerprint(root)}))
            base = fixture_commit(root)
            for name, content in (("docs/examples/config.xml", "<config />"), ("build/notes.txt", "Notes")):
                path = root / name
                path.parent.mkdir(parents=True)
                path.write_text(content)
            self.assertFalse(graph_changed(root, base, fixture_commit(root)))
            self.assertTrue(check_fingerprint(root))

    def test_restore_outputs_are_not_recorded_as_repository_imports(self):
        (ROOT / "artifacts").mkdir(exist_ok=True)
        with TemporaryDirectory(dir=ROOT / "artifacts") as temp:
            root = Path(temp)
            fixture_git(root, "init", "-q")
            (root / ".gitignore").write_text("obj/\n")
            (root / "App.gsproj").write_text("<Project />")
            authored = "build/App.gsproj.nuget.g.props"
            (root / authored).parent.mkdir()
            (root / authored).write_text("<Project />")
            fixture_commit(root)
            before = fingerprint(root, [authored])
            generated = ("obj/App.gsproj.nuget.g.props", "local-output/App.gsproj.nuget.g.targets")
            for name in generated:
                path = root / name
                path.parent.mkdir()
                path.write_text("<Project />")
            evaluated = recorded_imports(root, {authored, *generated}, ["App.gsproj"])
            self.assertEqual([authored], evaluated)
            self.assertEqual(before, fingerprint(root, evaluated))


class PromptRidShadowTests(unittest.TestCase):
    def test_changes_keep_every_suite_and_verify_wire_without_changing_deployed_rids(self):
        paths = POLICY["prompt-rid-pilot"]
        deployed = existing_coverage(paths, [], lambda _: False)
        selected = candidate(GRAPH, POLICY, paths, [], lambda _: False,
                             prompt_safe=lambda files: prompt_inputs_safe(ROOT, "HEAD", "HEAD", files))
        self.assertEqual(PROMPT_RID_REASON, selected["reason"])
        self.assertEqual(list(RIDS), deployed["rids"])
        self.assertEqual(["linux-x64", "linux-musl-arm64", "win-x64"], selected["rids"])
        self.assertEqual(selected["catalog_suites"], selected["suites"])
        self.assertEqual("full", selected["compile"])
        self.assertTrue(selected["wire"])
        self.assertIn("junit-conformance-wire", selected["reports"])
        self.assertEqual({"rids": ["linux-arm64", "linux-musl-x64", "osx-arm64", "win-arm64"],
                          "publish": {"osx-arm64": ["aot"]}}, prompt_omissions(deployed, selected))

    def test_risk_guard_and_existing_label_controls_still_apply(self):
        def select(paths, labels=(), safe=True):
            return candidate(GRAPH, POLICY, paths, labels, lambda _: False, prompt_safe=lambda _: safe)

        for additions, labels, safe in (
            ([], ["ci:full"], True),
            ([], [], False),
            (["src/Galaxy.Runtime.Core/Prompts/NewPrompt.gs"], [], True),
            (["src/Galaxy.Runtime.Core/Hosting/LifecycleEffects.gs"], [], True),
            (["conformance/spec-tables/other.json"], [], True),
        ):
            with self.subTest(additions=additions, labels=labels, safe=safe):
                self.assertEqual(list(RIDS), select([PROMPT_ASSEMBLER, *additions], labels, safe)["rids"])
        self.assertEqual(["linux-x64", "linux-musl-arm64", "osx-arm64", "win-x64"],
                         select([PROMPT_ASSEMBLER], ["ci:osx-arm64"])["rids"])

    def test_platform_metadata_and_renames_are_checked_in_real_git_blobs(self):
        (ROOT / "artifacts").mkdir(exist_ok=True)
        with TemporaryDirectory(dir=ROOT / "artifacts") as temp:
            root = Path(temp)
            fixture_git(root, "init", "-q")
            paths = [PROMPT_ASSEMBLER, PROMPT_TEST, PROMPT_COVERAGE, PROMPT_SPEC_TABLE]
            for path in paths:
                (root / path).parent.mkdir(parents=True, exist_ok=True)
                (root / path).write_bytes((ROOT / path).read_bytes())
            base = fixture_commit(root)
            self.assertTrue(prompt_inputs_safe(root, base, base, paths))
            test = root / PROMPT_TEST
            original = test.read_text()
            test.write_text(original + "\nlet native = OperatingSystem.IsWindows()\n")
            risk = fixture_commit(root)
            self.assertFalse(prompt_inputs_safe(root, base, risk, paths))
            self.assertFalse(prompt_inputs_safe(root, risk, base, paths))
            test.write_text(original)
            coverage = (root / PROMPT_COVERAGE).read_text()
            (root / PROMPT_COVERAGE).write_text(coverage.replace("SystemPromptAssemblerTests", "ForeignTests"))
            (root / PROMPT_SPEC_TABLE).write_text(
                (root / PROMPT_SPEC_TABLE).read_text().replace("SystemPromptAssemblerTests", "ForeignTests"))
            self.assertFalse(prompt_inputs_safe(root, base, fixture_commit(root), paths))
            (root / PROMPT_ASSEMBLER).unlink()
            self.assertFalse(prompt_inputs_safe(root, base, fixture_commit(root), [PROMPT_ASSEMBLER]))

    def test_prompt_policy_rejects_host_api_edits_in_source_and_test_fixtures(self):
        (ROOT / "artifacts").mkdir(exist_ok=True)
        with TemporaryDirectory(dir=ROOT / "artifacts") as temp:
            root = Path(temp)
            fixture_git(root, "init", "-q")
            for path in (PROMPT_ASSEMBLER, PROMPT_TEST):
                (root / path).parent.mkdir(parents=True, exist_ok=True)
                (root / path).write_bytes((ROOT / path).read_bytes())
            base = fixture_commit(root)
            for path, api in (
                (PROMPT_ASSEMBLER, "RuntimeInformation.OSDescription"),
                (PROMPT_ASSEMBLER, "RuntimeInformation.ProcessArchitecture"),
                (PROMPT_ASSEMBLER, "OperatingSystem . IsBrowser()"),
                (PROMPT_ASSEMBLER, "StringBuilder().AppendLine()"),
                (PROMPT_TEST, "Environment.OSVersion"),
                (PROMPT_TEST, "Environment.\n    NewLine"),
                (PROMPT_TEST, "Path.DirectorySeparatorChar"),
            ):
                with self.subTest(api=api):
                    (root / path).write_text((ROOT / path).read_text() + f"\nlet host = {api}\n")
                    self.assertFalse(prompt_inputs_safe(root, base, fixture_commit(root), [path]))
                    (root / path).write_bytes((ROOT / path).read_bytes())

    def test_artifact_records_omissions_separately_from_full_label_plan(self):
        (ROOT / "artifacts").mkdir(exist_ok=True)
        with TemporaryDirectory(dir=ROOT / "artifacts") as temp:
            root = Path(temp)
            fixture_git(root, "init", "-q")
            for path in (*DIGEST_INPUTS, PROMPT_ASSEMBLER):
                (root / path).parent.mkdir(parents=True, exist_ok=True)
                (root / path).write_bytes((ROOT / path).read_bytes())
            fixture_commit(root)
            (root / PROJECT_GRAPH).write_text(json.dumps({**GRAPH, "inputs": fingerprint(root), "imports": []}))
            base = fixture_commit(root)
            assembler = root / PROMPT_ASSEMBLER
            assembler.write_text(assembler.read_text() + "\n")
            head = fixture_commit(root)
            fixture_git(root, "checkout", "--quiet", "--detach", base)
            with patch("component_shadow.ROOT", root):
                ordinary = plan(root, base, head, head, "pull_request", [])
                forced = plan(root, base, head, head, "pull_request", ["ci:full"])
            self.assertEqual(PROMPT_RID_REASON, ordinary["reason"])
            self.assertEqual(list(RIDS), forced["rids"])
            self.assertNotIn("would_skip", forced)
            self.assertEqual(ordinary["would_skip"], forced["would_skip_without_full_label"])
            self.assertEqual(ordinary["rids"], forced["without_full_label"]["rids"])
            self.assertEqual({"osx-arm64": ["aot"]}, ordinary["would_skip"]["publish"])
            self.assertEqual(["src/Galaxy.Runtime.Core/Prompts"], ordinary["product_directories"])
            broad = ordinary["candidates"][BROAD_CANDIDATE]
            self.assertEqual(broad["policy"], forced["candidates"][BROAD_CANDIDATE]["policy"])
            self.assertEqual(broad["reason"], forced["candidates"][BROAD_CANDIDATE]["without_full_label"]["reason"])
            rid_map = root / "ci/rid-change-map.json"
            rid_rules = json.loads(rid_map.read_text())
            rid_rules["reduced"].append("src/Galaxy.Runtime.Core/Agent/*.gs")
            rid_map.write_text(json.dumps(rid_rules))
            (root / PROJECT_GRAPH).write_text(json.dumps({
                **json.loads((root / PROJECT_GRAPH).read_text()), "suites": list(reversed(GRAPH["suites"])),
            }))
            new_base = fixture_commit(root)
            with patch("component_shadow.ROOT", root):
                updated = plan(root, new_base, head, head, "pull_request", [])
            self.assertNotEqual(ordinary["policy"], updated["policy"])
            self.assertEqual(broad["policy"], updated["candidates"][BROAD_CANDIDATE]["policy"])

    def test_full_label_uses_the_exact_deployed_platform_predicate(self):
        (ROOT / "artifacts").mkdir(exist_ok=True)
        with TemporaryDirectory(dir=ROOT / "artifacts") as temp:
            root = Path(temp)
            fixture_git(root, "init", "-q")
            path = "src/Galaxy.Base.Strings/InterfaceStrings.gs"
            for policy_file in DIGEST_INPUTS:
                (root / policy_file).parent.mkdir(parents=True, exist_ok=True)
                (root / policy_file).write_bytes((ROOT / policy_file).read_bytes())
            source = root / path
            source.parent.mkdir(parents=True)
            source.write_text('let message = "file. Linux instructions"\n')
            fixture_commit(root)
            (root / PROJECT_GRAPH).write_text(json.dumps({**GRAPH, "inputs": fingerprint(root), "imports": []}))
            base = fixture_commit(root)
            source.write_text(source.read_text() + 'let hint = "Try again"\n')
            head = fixture_commit(root)
            fixture_git(root, "checkout", "--quiet", "--detach", base)
            with patch("component_shadow.ROOT", root):
                result = plan(root, base, head, head, "pull_request", ["ci:full"])
            self.assertTrue(platform_risk(root, base, head, [path]))
            baseline = result["existing_without_full_label"]["rids"]
            broad = result["candidates"][BROAD_CANDIDATE]["without_full_label"]["rids"]
            self.assertEqual({"linux-x64", "linux-musl-arm64", "win-x64"}, set(baseline))
            self.assertEqual(baseline, broad)


class WorkflowIsolationTests(unittest.TestCase):
    def test_only_gate_requires_the_isolated_graph_job(self):
        workflow = (ROOT / ".github/workflows/ci.yml").read_text()
        classifier = workflow.split("\n  changes:\n", 1)[1].split("\n  project-graph:\n", 1)[0]
        graph_job = workflow.split("\n  project-graph:\n", 1)[1].split("\n  component-shadow:\n", 1)[0]
        gate, jobs = workflow.split("\n  gate:\n", 1)[1], workflow.split("\n  gate:\n", 1)[0]
        self.assertNotIn("component_shadow.py", classifier)
        self.assertNotIn("needs:", graph_job)
        self.assertIn("component_shadow.py check-fingerprint", graph_job)
        self.assertNotIn("needs.project-graph", jobs)
        self.assertFalse(any("project-graph" in line for line in jobs.splitlines()
                             if line.startswith("    needs:")))
        self.assertIn("GRAPH_RESULT: ${{ needs.project-graph.result }}", gate)

    def test_shadow_is_not_required_and_only_runs_the_verified_base_worktree(self):
        workflow = (ROOT / ".github/workflows/ci.yml").read_text()
        shadow = workflow.split("\n  component-shadow:\n", 1)[1].split("\n  build-and-test:", 1)[0]
        authoritative = workflow.replace("\n  component-shadow:\n" + shadow, "")
        for line in authoritative.splitlines():
            if line.lstrip().startswith("needs:"):
                self.assertNotIn("component-shadow", line)
        self.assertIn("continue-on-error: true", shadow)
        step = shadow.split("      - name: Compute advisory component plan from base policy\n", 1)[1]
        script = dedent(step.split("        run: |\n", 1)[1].split("\n      - name:", 1)[0])
        (ROOT / "artifacts").mkdir(exist_ok=True)
        with TemporaryDirectory(dir=ROOT / "artifacts") as temp:
            checkout, runner = Path(temp) / "checkout", Path(temp) / "runner"
            checkout.mkdir()
            runner.mkdir()
            fixture_git(checkout, "init", "-q")
            source = checkout / "ci/component_shadow.py"
            source.parent.mkdir()
            source.write_text("print('verified base policy fixture')\n")
            base = fixture_commit(checkout)
            source.write_text("raise RuntimeError('PR policy must not run')\n")
            planted = checkout / ".ci-base-policy/ci/component_shadow.py"
            planted.parent.mkdir(parents=True)
            planted.write_text("raise RuntimeError('planted worktree must not run')\n")
            head = fixture_commit(checkout)
            summary = runner / "summary"
            env = dict(os.environ, BASE_SHA=base, HEAD_SHA=head, RUNNER_TEMP=str(runner),
                       GITHUB_WORKSPACE=str(checkout), GITHUB_STEP_SUMMARY=str(summary),
                       GITHUB_OUTPUT=str(runner / "out"))
            command = ["bash", "-eo", "pipefail", "-c", script]
            subprocess.run(command, cwd=checkout, env=env, check=True, capture_output=True, timeout=30)
            self.assertEqual("verified base policy fixture\n", summary.read_text())
            self.assertEqual(base, fixture_git(runner / "component-shadow-policy", "rev-parse", "HEAD"))
            stale = subprocess.run(command, cwd=checkout, env=env, capture_output=True, timeout=30)
            self.assertNotEqual(0, stale.returncode)
            self.assertEqual("verified base policy fixture\n", summary.read_text())


class ComparisonTests(unittest.TestCase):
    def fixture(self):
        head, checkout = "1" * 40, "2" * 40
        run = {"event": "pull_request", "id": 55, "head_sha": head, "conclusion": "success"}
        plan = dict(version=1, event="pull_request", run=55, attempt=1, pr=10, head=head,
                    checkout=checkout, base="3" * 40, merge_base="4" * 40, policy="5" * 64,
                    reason="reviewed-pilot", labels=[], rids=list(RIDS[:3]), suites=["Chosen.Tests"], compile="full",
                    catalog_suites=["Chosen.Tests", "OnFullOnly.Tests"], publish={}, wire=False,
                    reports=expected_reports(RIDS[:3], False),
                    components={"one": "changed-input", "two": "outside-closure"})
        jobs, reports = [], {}
        for rid in RIDS:
            jobs.append({"name": f"Build and test {rid} / {rid} (native)", "conclusion": "success",
                         "run_attempt": 1, "steps": [
                             {"name": step, "conclusion": "success"} for step in REPORT_STEPS.values()]})
            reports[(55, 1, rid)] = {"head_sha": head, "sha": checkout, "tests": {
                "failed": 0, "malformed": 0, "assemblies": [
                    {"report": f"{suite}-results-{rid}", "cases": 1, "passed": 1, "failed": 0, "other": 0}
                    for suite in plan["catalog_suites"]]}}
        jobs.append({"name": "gate", "conclusion": "success"})
        return run, plan, jobs, reports

    def test_stale_plan_remains_diagnostic_but_not_policy_evidence(self):
        run, plan, jobs, reports = self.fixture()
        suites = [f"test/{name}/{name}.gsproj" for name in plan["catalog_suites"]]
        stale = {**plan, **full("stale-graph", projects=["one", "two"], suites=suites)}
        row = compare(run, 1, stale, jobs, reports)
        self.assertEqual("stale-graph", row["reason"])
        self.assertEqual(stale["merge_base"], row["merge_base"])
        self.assertIn("shadow policy: stale-graph", row["gaps"])
        cohort = summarize([stale], [row])["per_policy"][plan["policy"]]
        self.assertEqual({}, cohort["component_hits"])
        self.assertEqual(0, cohort["qualifying_full_prs"])
        del stale["merge_base"]
        legacy = compare(run, 1, stale, jobs, reports)
        self.assertIsNone(legacy["merge_base"])
        self.assertIn("legacy stale graph plan did not record merge base", legacy["gaps"])
        self.assertFalse(summarize([stale], [legacy])["rid_candidates"])
        with self.assertRaisesRegex(ValueError, "stale-graph: missing usable plan identity or catalog"):
            compare(run, 1, {**stale, "catalog_suites": []}, jobs, reports)

    def test_report_counts_distinct_prs_and_omitted_rid_failures_per_candidate_and_directory(self):
        run, plan, jobs, reports = self.fixture()
        directory = "src/Galaxy.Runtime.Core/Agent"
        plan["product_directories"] = [directory]
        plan["candidates"] = {BROAD_CANDIDATE: {
            **{key: plan[key] for key in SELECTION_FIELDS},
            "policy": "6" * 64, "reason": BROAD_CANDIDATE, "suites": plan["catalog_suites"],
        }}
        green = compare(run, 1, plan, jobs, reports)
        rid = next(rid for rid in RIDS if rid not in plan["rids"])
        omitted = next(job for job in jobs if job["name"].startswith(f"Build and test {rid} /"))
        omitted["conclusion"] = "failure"
        tests = reports[(55, 1, rid)]["tests"]
        tests["failed"] = 1
        tests["assemblies"][0].update(passed=0, failed=1)
        red = compare({**run, "conclusion": "failure"}, 1, plan, jobs, reports)
        self.assertEqual([rid], red["candidates"][BROAD_CANDIDATE]["missed_rids"])
        totals = summarize([plan, plan], [green, red])["rid_candidates"]
        for name, digest in (("existing", plan["policy"]), (BROAD_CANDIDATE, "6" * 64)):
            self.assertEqual({"qualifying_full_prs": 1, "missed_failures": 1, "retry_missed_failures": 0},
                             totals[name][digest]["per_directory"][directory])

    def test_rid_only_prompt_plan_qualifies_and_detects_failure_on_omitted_rid(self):
        run, plan, jobs, reports = self.fixture()
        other = compare(run, 1, plan, jobs, reports)
        plan.update(reason=PROMPT_RID_REASON, suites=plan["catalog_suites"])
        row = compare(run, 1, plan, jobs, reports)
        self.assertEqual([], row["omissions"]["suites"])
        stats = summarize([plan, plan], [row, {**other, "pr": 11}])["per_policy"][plan["policy"]]
        self.assertEqual(2, stats["qualifying_full_prs"])
        self.assertEqual(1, stats["by_candidate"][PROMPT_RID_REASON]["qualifying_full_prs"])
        run["conclusion"] = "failure"
        jobs[-2]["conclusion"] = "failure"
        failure = compare(run, 1, plan, jobs, reports)
        self.assertEqual([f"{RIDS[-1]}: failure"], failure["missed"])
        stats = summarize([plan], [failure])
        self.assertEqual(1, stats["missed_failures"])
        self.assertEqual(1, stats["per_policy"][plan["policy"]]["by_candidate"][PROMPT_RID_REASON]["missed_failures"])

    def test_omitted_rid_counts_once_with_suite_failure_details(self):
        run, plan, jobs, reports = self.fixture()
        plan.update(reason=PROMPT_RID_REASON, suites=plan["catalog_suites"])
        rid = "win-arm64"
        job = next(job for job in jobs if job["name"] == f"Build and test {rid} / {rid} (native)")
        tests = reports[(55, 1, rid)]["tests"]
        tests["failed"] = 2
        for suite in tests["assemblies"]:
            suite.update(passed=0, failed=1)
        for conclusion, evidence in (("failure", "failure"), ("success", "suite failure")):
            with self.subTest(conclusion=conclusion):
                job["conclusion"] = conclusion
                row = compare(run, 1, plan, jobs, reports)
                self.assertEqual([f"{rid}: {evidence}"], row["missed"])
                self.assertEqual([f"{rid}/Chosen.Tests: 1 failed", f"{rid}/OnFullOnly.Tests: 1 failed"],
                                 row["missed_details"])
                stats = summarize([plan], [row])
                self.assertEqual(1, stats["missed_failures"])
                self.assertEqual(
                    1, stats["per_policy"][plan["policy"]]["by_candidate"][PROMPT_RID_REASON]["missed_failures"])

    def test_automatic_sampling_reads_original_failed_attempt_and_preserves_gaps(self):
        run, plan, jobs, reports = self.fixture()
        run.update(run_attempt=2, conclusion="success")
        jobs[-2]["conclusion"] = "failure"
        jobs[-1]["conclusion"] = "failure"
        rid = RIDS[0]
        report = {**reports[(55, 1, rid)], "version": 1, "run": 55, "attempt": 2, "rid": rid,
                  "cache": "warm", "complete": True, "unfinished_phase": None, "phases": []}
        report["tests"].update(cases=2, skipped=0)
        artifacts = [
            {"name": PLAN_ARTIFACT, "id": 1, "expired": False},
            {"name": f"ci-timing-{rid}-attempt-1", "id": 2, "expired": False},
            {"name": f"ci-timing-{rid}-attempt-2", "id": 3, "expired": False},
        ]

        def fixture_api(repo, url):
            if url.startswith("actions/workflows/ci.yml/runs?"):
                self.assertIn("status=completed", url)
                self.assertIn("event=pull_request", url)
                self.assertNotIn("conclusion", url)
                return {"total_count": 9, "workflow_runs": [run, {**run, "id": 66}]}
            if url == "actions/runs/55/artifacts?per_page=100":
                return {"total_count": len(artifacts), "artifacts": artifacts}
            if url == "actions/runs/55/attempts/1":
                return {**run, "run_attempt": 1, "conclusion": "failure"}
            if url == "actions/runs/55/attempts/1/jobs?per_page=100":
                return {"total_count": len(jobs), "jobs": jobs}
            self.fail(f"Unexpected request {url}")

        with patch("compare_component_shadow.api", side_effect=fixture_api), \
                patch("compare_component_shadow.download_json", side_effect=[plan, report]) as download:
            evidence = recent_evidence("example/repo", date(2026, 12, 26), 1)
        self.assertEqual([1, 2], [call.args[1]["id"] for call in download.call_args_list])
        self.assertEqual(9, evidence["sample"]["matching_runs"])
        self.assertIn("timing identity", evidence["unclassifiable"][0]["reason"])
        self.assertIn(f"{RIDS[-1]}: failure", evidence["attempts"][0]["missed"])
        policy = evidence["per_policy"][plan["policy"]]
        self.assertEqual(0, policy["qualifying_full_prs"])
        self.assertEqual({"selected": 0, "full_samples": 1, "selection_rate": 0.0},
                         policy["component_hits"]["two"])

    def test_retained_rid_reports_omitted_publish_failure_but_not_ambiguous_form(self):
        run, plan, jobs, reports = self.fixture()
        rid = RIDS[0]
        job = jobs[0]
        job["conclusion"] = "failure"
        job["steps"].extend([
            {"name": "CI cohort (pr-verified-full, 45 min, aot=true, r2r=true) and advisory cutoffs",
             "conclusion": "success"},
            {"name": "Upload published executables (Unix tar.gz preserving +x mode)", "conclusion": "failure"},
        ])
        self.assertEqual([f"{rid}: missed publish artifact failure"],
                         compare(run, 1, plan, jobs, reports)["missed"])
        plan["publish"] = {rid: ["aot"]}
        ambiguous = compare(run, 1, plan, jobs, reports)
        self.assertEqual([], ambiguous["missed"])
        self.assertIn(f"{rid}: failed outside categorized suites", ambiguous["gaps"])
        job["conclusion"] = "timed_out"
        job["steps"][-1] = {"name": "Build, test, and optionally publish and verify (Unix native host)",
                            "conclusion": "cancelled", "started_at": "2026-12-26T00:00:00Z"}
        reports[(55, 1, rid)].update(unfinished_phase="r2r:galaxy", invalid_markers=0, missing_phases=[])
        self.assertEqual([f"{rid}: missed r2r:galaxy failure"],
                         compare(run, 1, plan, jobs, reports)["missed"])

    def test_cancelled_attempt_retains_confirmed_failures_without_counting_cancellation(self):
        run, plan, jobs, reports = self.fixture()
        run["conclusion"] = "cancelled"
        cancelled, timeout, failed = RIDS[-3:]
        for job_id, job, status in zip((30, 31, 32), jobs[-4:-1], ("cancelled", "cancelled", "failure")):
            job.update(id=job_id, conclusion=status,
                       check_run_url=f"https://api.github.com/repos/example/repo/check-runs/{job_id}")
            job["steps"][0]["started_at"] = "2026-12-26T00:00:00Z"
        jobs[-1]["conclusion"] = "cancelled"
        annotation = {"annotation_level": "failure", "path": ".github", "start_line": 1,
                      "message": "The job has exceeded the maximum execution time of 30m0s"}
        with patch("compare_component_shadow.api", return_value={"total_count": len(jobs), "jobs": jobs}), \
                patch("report_scheduled_failure.pages", side_effect=[[], [annotation]]):
            row = compare(run, 1, plan, attempt_jobs("example/repo", 55, 1), reports)
        self.assertTrue(row["full_matrix"])
        self.assertEqual(sorted([f"{timeout}: timed_out", f"{failed}: failure"]), row["missed"])
        self.assertIn(f"{cancelled}: job cancelled without a confirmed timeout", row["gaps"])
        policy = summarize([plan], [row])["per_policy"][plan["policy"]]
        self.assertEqual(0, policy["qualifying_full_prs"])
        self.assertEqual({}, policy["component_hits"])

    def test_hard_publish_timeout_uses_job_log_when_no_timing_artifact_exists(self):
        run, plan, jobs, reports = self.fixture()
        run.update(run_attempt=1, conclusion="cancelled")
        rid = RIDS[0]
        plan["publish"] = {rid: ["aot"]}
        job = jobs[0]
        job.update(id=30, conclusion="timed_out")
        job["steps"].append({"name": "Build, test, and optionally publish and verify (Unix native host)",
                             "conclusion": "cancelled", "started_at": "2026-12-26T00:00:00Z"})
        del reports[(55, 1, rid)]
        lines = ("2026-12-26T00:01:00.1234567Z ci-phase: aot:galaxy-runtime 1798243260\n"
                 "2026-12-26T00:02:00.1234567Z ci-phase: r2r:galaxy-runtime 1798243320\n"
                 "2026-12-26T00:03:00.1234567Z ##[error]The operation was canceled.\n")
        with patch("compare_component_shadow.api", return_value={"total_count": len(jobs), "jobs": jobs}), \
                patch("compare_component_shadow.gh", return_value=lines) as log:
            row = collect_attempt("example/repo", run, 1, plan, reports)
        log.assert_called_once_with("example/repo", "actions/jobs/30/logs", "--allow-escape-sequences")
        self.assertEqual([f"{rid}: missed r2r:galaxy-runtime failure"], row["missed"])
        self.assertIn(f"{rid}: missing or stale suite evidence", row["gaps"])

    def test_failed_product_step_uses_log_when_timing_evidence_is_unusable(self):
        run, plan, jobs, reports = self.fixture()
        run.update(run_attempt=1, conclusion="failure")
        rid = RIDS[0]
        plan["publish"] = {rid: ["aot"]}
        job = jobs[0]
        job.update(id=30, conclusion="failure")
        job["steps"].append({"name": "Build, test, and optionally publish and verify (Unix native host)",
                             "conclusion": "failure"})
        key = (55, 1, rid)
        other_reports = {k: v for k, v in reports.items() if k != key}
        markers = ("2026-12-26T00:01:00.1234567Z ci-phase: aot:galaxy-runtime 1798243260\n"
                   "2026-12-26T00:02:00.1234567Z ci-phase: r2r:galaxy-runtime 1798243320\n")
        valid = dict(reports[key], invalid_markers=0, missing_phases=[], unfinished_phase=None)
        for artifact, lines, expected in [
            (None, markers, [f"{rid}: missed r2r:galaxy-runtime failure"]),
            (dict(valid, invalid_markers=1), markers, [f"{rid}: missed r2r:galaxy-runtime failure"]),
            (valid, markers, [f"{rid}: missed r2r:galaxy-runtime failure"]),
            (None, "", []),
        ]:
            with self.subTest(artifact=artifact, lines=lines), \
                    patch("compare_component_shadow.api", return_value={"total_count": len(jobs), "jobs": jobs}), \
                    patch("compare_component_shadow.gh", return_value=lines) as log:
                evidence = other_reports if artifact is None else {**other_reports, key: artifact}
                row = collect_attempt("example/repo", run, 1, plan, evidence)
                log.assert_called_once_with("example/repo", "actions/jobs/30/logs", "--allow-escape-sequences")
                self.assertEqual(expected, row["missed"])
                if not lines:
                    self.assertIn(f"{rid}: missing or stale suite evidence", row["gaps"])

    def test_cancelled_wire_job_does_not_hide_an_earlier_verification_failure(self):
        run, plan, jobs, reports = self.fixture()
        run["conclusion"] = "cancelled"
        wire = {"name": "Wire conformance", "conclusion": "cancelled", "steps": [
            {"name": "Verify the wire CLI using the product build", "conclusion": "failure"},
            {"name": "Upload Wire report", "conclusion": "cancelled"},
        ]}
        jobs.append(wire)
        self.assertEqual(["Wire: verification failed before cancellation"],
                         compare(run, 1, plan, jobs, reports)["missed"])
        wire["steps"][0]["conclusion"] = "success"
        row = compare(run, 1, plan, jobs, reports)
        self.assertEqual([], row["missed"])
        self.assertIn("Wire: job cancelled without a confirmed timeout", row["gaps"])

    def test_clean_full_retry_is_diagnostic_only(self):
        run, plan, jobs, reports = self.fixture()
        plan["attempt"] = run["run_attempt"] = 2
        for job in jobs:
            job["run_attempt"] = 2
        reports = {(run_id, 2, rid): value for (run_id, _, rid), value in reports.items()}
        row = compare(run, 2, plan, jobs, reports)
        self.assertTrue(row["full_matrix"])
        self.assertEqual([], row["gaps"])
        self.assertTrue(any(row["omissions"].values()))
        policy = summarize([plan], [row])["per_policy"][plan["policy"]]
        self.assertEqual(0, policy["qualifying_full_prs"])
        self.assertEqual({}, policy["component_hits"])

    def test_failed_retry_misses_do_not_contribute_to_first_attempt_rollout(self):
        run, plan, jobs, reports = self.fixture()
        plan["attempt"] = run["run_attempt"] = 2
        run["conclusion"] = jobs[-1]["conclusion"] = jobs[-2]["conclusion"] = "failure"
        for job in jobs:
            job["run_attempt"] = 2
        reports = {(run_id, 2, rid): value for (run_id, _, rid), value in reports.items()}
        row = compare(run, 2, plan, jobs, reports)
        self.assertEqual([f"{RIDS[-1]}: failure"], row["missed"])
        totals = summarize([plan], [row])
        self.assertEqual(0, totals["missed_failures"])
        self.assertEqual(1, totals["retry_missed_failures"])
        self.assertEqual(0, totals["per_policy"][plan["policy"]]["missed_failures"])
        self.assertEqual(1, totals["per_policy"][plan["policy"]]["retry_missed_failures"])

    def test_reports_missed_failure_on_cut_suite_even_when_selected_rid_runs(self):
        run, plan, jobs, reports = self.fixture()
        rid = RIDS[0]
        jobs[0]["conclusion"] = "failure"
        tests = reports[(55, 1, rid)]["tests"]
        tests["failed"] = 1
        tests["assemblies"][1].update(passed=0, failed=1)
        row = compare(run, 1, plan, jobs, reports)
        self.assertEqual([f"{rid}/OnFullOnly.Tests: 1 failed"], row["missed"])
        self.assertEqual([], row["gaps"])
        self.assertEqual(1, summarize([plan], [row])["missed_failures"])

    def test_single_form_upload_does_not_prove_both_candidate_forms_were_covered(self):
        run, plan, jobs, reports = self.fixture()
        rid = RIDS[0]
        plan["publish"] = {rid: ["aot", "r2r"]}
        jobs[0]["steps"] += [
            {"name": "CI cohort (pr-verified-full, 45 min, aot=true, r2r=false) and advisory cutoffs",
             "conclusion": "success"},
            {"name": "Upload published executables (Unix tar.gz preserving +x mode)", "conclusion": "success"},
        ]
        row = compare(run, 1, plan, jobs, reports)
        self.assertEqual({rid: ("aot",)}, row["actual_publish_forms"])
        self.assertEqual([f"publish not observed on {rid}/r2r"], row["gaps"])

    def test_non_pr_publish_coverage_still_requires_ready_to_run(self):
        expected = candidate(GRAPH, POLICY, [SDK_ERROR], [], lambda _: False, event="push")["publish"]
        observed = dict.fromkeys(RIDS, ("aot", "r2r"))
        self.assertEqual(([], []), compare_publish_coverage(expected, observed))
        observed["osx-arm64"] = ("aot",)
        self.assertEqual((["osx-arm64/r2r"], []), compare_publish_coverage(expected, observed))

    def test_incomplete_omitted_suite_still_records_confirmed_failure(self):
        run, plan, jobs, reports = self.fixture()
        rid = RIDS[0]
        tests = reports[(55, 1, rid)]["tests"]
        tests["assemblies"][1].update(cases=2, passed=0, failed=1, other=1)
        row = compare(run, 1, plan, jobs, reports)
        self.assertEqual([f"{rid}/OnFullOnly.Tests: 1 failed"], row["missed"])
        self.assertTrue(row["gaps"])

    def test_missing_mandatory_uploads_on_omitted_rid_disqualify_attempt(self):
        run, plan, jobs, reports = self.fixture()
        rid = RIDS[-1]
        jobs[len(RIDS) - 1]["steps"] = []
        row = compare(run, 1, plan, jobs, reports)
        self.assertTrue(row["full_matrix"])
        self.assertIn(f"trx-{rid}", " ".join(row["gaps"]))
        self.assertIn(f"checkpoint-p02-{rid}", " ".join(row["gaps"]))
        self.assertEqual(0, summarize([plan], [row])["per_policy"][plan["policy"]]["qualifying_full_prs"])

    def test_zero_cases_stale_missing_reports_and_reused_jobs_are_not_complete(self):
        run, plan, jobs, reports = self.fixture()
        reports[(55, 1, RIDS[0])]["tests"]["assemblies"][0].update(cases=0, passed=0)
        reports[(55, 1, RIDS[1])]["sha"] = "0" * 40
        del reports[(55, 1, RIDS[2])]
        jobs[len(RIDS) - 1]["run_attempt"] = 0
        row = compare(run, 1, plan, jobs, reports)
        self.assertFalse(row["full_matrix"])
        self.assertEqual(4 + 1, len(row["gaps"]))
        self.assertEqual(0, summarize([plan], [row])["per_policy"][plan["policy"]]["qualifying_full_prs"])
        with self.assertRaisesRegex(ValueError, "identity"):
            compare(run, 2, plan, jobs, reports)
        with self.assertRaisesRegex(ValueError, "invalid"):
            compare(run, 1, {**plan, "rids": [RIDS[0], RIDS[0]]}, jobs, reports)

    def test_full_override_counterfactual_compares_without_changing_label_plan(self):
        run, plan, jobs, reports = self.fixture()
        overridden = {**plan, "reason": "full-label", "labels": ["ci:full"], "rids": list(RIDS),
                      "existing_without_full_label": {"rids": plan["rids"], "wire": False, "publish": {}},
                      "without_full_label": {key: copy.deepcopy(plan[key]) for key in
                                             SELECTION_FIELDS}}
        row = compare(run, 1, overridden, jobs, reports)
        self.assertTrue(row["counterfactual_full_label"])
        self.assertEqual(plan["rids"], row["candidate_rids"])
        self.assertEqual(1, summarize([overridden, overridden], [row, {**row, "run": 56}])
                         ["per_policy"][plan["policy"]]["qualifying_full_prs"])
        self.assertEqual(list(RIDS), overridden["rids"])
        self.assertEqual([], row["omissions"]["rids"])
        self.assertEqual(["OnFullOnly.Tests"], row["omissions"]["suites"])

    def test_docs_only_full_override_adds_no_rollout_evidence(self):
        run, plan, jobs, reports = self.fixture()
        paths = ["docs/adr/example.md"]
        normal = existing_coverage(paths, [], lambda _: False)
        candidate_without_label = {key: plan[key] for key in SELECTION_FIELDS}
        candidate_without_label.update(reason="known-docs", rids=[], compile="none", reports=[], suites=[])
        overridden = {**plan, "reason": "full-label", "labels": ["ci:full"], "rids": list(RIDS),
                      "existing_without_full_label": normal, "without_full_label": candidate_without_label}
        row = compare(run, 1, overridden, jobs, reports)
        self.assertEqual([], row["gaps"])
        self.assertFalse(any(row["omissions"].values()))
        self.assertEqual(0, summarize([overridden], [row])["per_policy"][plan["policy"]]["qualifying_full_prs"])
        with self.assertRaisesRegex(ValueError, "missing or invalid deployed coverage"):
            compare(run, 1, {**overridden, "existing_without_full_label": None}, jobs, reports)

    def test_full_pr_fallback_has_no_publish_gaps_with_all_four_representatives(self):
        run, plan, jobs, reports = self.fixture()
        suites = [f"test/{name}/{name}.gsproj" for name in plan["catalog_suites"]]
        fallback = {**plan, **full("unreviewed-input", suites=suites)}
        for rid, job in zip(RIDS, jobs):
            if rid in PR_PUBLISH_RIDS:
                upload = "Windows" if rid.startswith("win-") else "Unix tar.gz preserving +x mode"
                job["steps"] += [
                    {"name": "CI cohort (pr-verified-full, 45 min, aot=true, r2r=false) and advisory cutoffs",
                     "conclusion": "success"},
                    {"name": f"Upload published executables ({upload})", "conclusion": "success"},
                ]
        jobs.append({"name": "Wire conformance", "conclusion": "success"})
        row = compare(run, 1, fallback, jobs, reports)
        self.assertEqual([], row["gaps"])
        self.assertFalse(any(row["omissions"].values()))

        narrowed = {**fallback, "reason": "reviewed-pilot", "suites": ["Chosen.Tests"]}
        row = compare(run, 1, narrowed, jobs, reports)
        self.assertEqual([], row["gaps"])
        self.assertEqual(1, summarize([narrowed], [row])["per_policy"][plan["policy"]]["qualifying_full_prs"])

    def test_non_narrowing_fallbacks_do_not_count_and_policies_stay_separate(self):
        run, plan, jobs, reports = self.fixture()
        full = {**plan, "reason": "unreviewed-input", "rids": list(RIDS),
                "suites": plan["catalog_suites"], "reports": expected_reports(RIDS, False)}
        first = compare(run, 1, plan, jobs, reports)
        fallback = compare(run, 1, full, jobs, reports)
        second_policy = "2" * 64
        different = {**plan, "policy": second_policy}
        second = compare(run, 1, different, jobs, reports)
        self.assertEqual([], fallback["gaps"])
        result = summarize([plan, full, different], [first, {**fallback, "pr": 11}, {**second, "pr": 12}])
        self.assertEqual({plan["policy"]: 1, second_policy: 1},
                         {digest: cohort["qualifying_full_prs"] for digest, cohort in result["per_policy"].items()})
