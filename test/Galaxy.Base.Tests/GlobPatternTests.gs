package Galaxy.Base.Tests

import Galaxy.Base.IO
import Galaxy.Testing.Common
import System
import System.Collections.Generic
import System.ComponentModel
import System.Diagnostics
import System.IO
import System.Text
import System.Threading
import System.Threading.Tasks
import Xunit

public class GlobPatternTests {
    @Fact
    public func GlobRuleTable() {
        let cases = [](string, string, bool){
            ("src/*.ts", "src/a/b.ts", false),
            ("src/*.ts", "src/a.ts", true),
            ("src/*.ts", "src\\a.ts", false),
            ("src\\\\a.ts", "src\\a.ts", true),
            ("**/*.ts", "root.ts", true),
            ("**/*.ts", "src/a/b.ts", true),
            ("**/*.ts", "src/a/b.TS", false),
            ("src/**/b.ts", "src/b.ts", true),
            ("src/**/b.ts", "src/a/b.ts", true),
            ("src/**/b.ts", "src/ab.ts", false),
            ("{src/,lib/}**/*.ts", "src/main.ts", true),
            ("{src/,lib/}**/*.ts", "lib/nested/main.ts", true),
            ("{src/,pre}**/foo", "src/foo", true),
            ("{src/,pre}**/foo", "prefoo", false),
            ("{**,src}/foo", "foo", true),
            ("{**,src}/foo", "src/foo", true),
            ("{**,src}/foo", "a/b/foo", true),
            ("{**,src}{/foo,bar}", "foo", true),
            ("{**,src}{/foo,bar}", "xfoo", false),
            ("{pre\\,**/foo,other}", "pre,foo", false),
            ("{pre\\,**/foo,other}", "pre,/foo", true),
            ("pre**post", "prepost", true),
            ("pre**post", "pre-x-post", true),
            ("pre**post", "pre/a/post", true),
            ("x", "nested/x", true),
            ("!!x", "nested/x", true),
            ("!!x", "y", false),
            ("!!!x", "nested/x", false),
            ("!!!x", "y", true),
            ("!x", "nested/x", false),
            ("!x", "y", true),
            ("!./src/x", "./src/x", false),
            ("./!file", "file", false),
            ("./!file", "other", true),
            ("./src/x", "src/x", true),
            ("{a,b}", "b", true),
            ("{a,}", "a", true),
            ("{a,}", "", true),
            ("{name}", "{name}", true),
            ("{name}", "name", false),
            ("name{,s}.ts", "name.ts", true),
            ("{a,{b,c},}", "", true),
            ("{a,{b,c},}", "c", true),
            ("{a,{b,c},}", "d", false),
            ("\\!\\[x\\]\\*", "dir/![x]*", true),
            ("src/[!a-c]?.ts", "src/z1.ts", true),
            ("src/[!a-c]?.ts", "src/b1.ts", false),
            ("src/?.ts", "src/.ts", false)
        }
        Assert.True(GlobPattern.Compile("src/*.ts").IsMatch(".\\src\\a.ts", windowsSeparators: true))
        for (pattern, path, expected) in cases {
            let compiled = GlobPattern.Compile(pattern)
            Assert.True(compiled.IsValid, pattern)
            Assert.True(compiled.IsMatch(path) == expected, "$pattern on '$path': expected $expected")
        }
        Assert.False(GlobPattern.Compile("!!x").IsNegated)
        let warnings = List[string]()
        for pattern in []string{"!{a,b", "[a", "trailing\\", "[z-a]"} {
            let count = warnings.Count
            let malformed = GlobPattern.Compile(pattern, warnings.Add)
            Assert.False(malformed.IsValid, pattern)
            Assert.False(malformed.IsMatch("a"))
            Assert.False(malformed.IsMatch(pattern))
            Assert.Equal(count + 1, warnings.Count)
        }
    }

    @Fact
    public func ImpossibleWidthsAvoidWorkAndAmbiguousMatchesHaveABudget() {
        let compiled = GlobPattern.Compile("**/" + String.Empty.PadLeft(8192, 'a') + ".json")
        Assert.False(compiled.IsMatch("tiny.json"))
        let before = GC.GetAllocatedBytesForCurrentThread()
        for _ in 0 ... 256 { Assert.False(compiled.IsMatch("tiny.json")) }
        Assert.True(GC.GetAllocatedBytesForCurrentThread() - before < 128 * 1024)

        let ambiguous = GlobProgram.Compile("src/**/{a*,b*}/end", false)!!
        Assert.Null(ambiguous.Matches("src/dir/a1/end".AsSpan(), workBudget: 8))
        Assert.True(ambiguous.Matches("src/dir/a1/end".AsSpan()) == true)
    }

    @Fact
    public func BudgetFailureSurvivesNegationAndIgnoredAncestors() {
        let body = StringBuilder()
        for _ in 0 ... 1024 { let _ = body.Append("*a") }
        let _ = body.Append('b')
        let pattern = body.ToString()
        let ancestor = String.Empty.PadLeft(2048, 'a')
        let negated = GlobPattern.Compile("!$pattern")
        Assert.True(negated.IsMatch("short"))
        Assert.Throws[GlobMatchBudgetExceededException](() -> { let _ = negated.IsMatch(ancestor) })

        let matcher = GitIgnoreMatcher([]GitIgnoreFile{GitIgnoreFile("", "/a*\n!$pattern\n")})
        Assert.True(matcher.IsIgnored("a/child"))
        Assert.Throws[GlobMatchBudgetExceededException](() -> { let _ = matcher.IsIgnored("$ancestor/child") })
    }

    @SkippableFact
    public async func RepositoryRulesAgreeWithGit() Task {
        using let work = TestTempDirectory("ignore-matcher")
        using let timeout = CancellationTokenSource(TestLiveness.Watchdog)
        let token = timeout.Token
        let initialize = GitStart(work, []string{"init", "--quiet", "--template="})
        try {
            let _ = await RunGitAsync(initialize, "", token, 0)
        } catch (error Win32Exception) when (error.NativeErrorCode == 2) {
            Skip.If(true, "Git is not installed or is not on PATH.")
        }

        let root = "\ufeff# comments\r\n*.tmp\r\n/dir/\r\n!dir/keep.tmp\r\n/x\r\n" +
            "!from-info\r\nwalk/**/secret\r\nonce/*/secret\r\ntrailing/**\r\n" +
            "**/cache/x\r\n\\#hash\r\n\\!bang\r\n!!literal\r\n" +
            "spaces   \r\nescaped\\ \r\nbrace{a,b}\r\nposix[[:digit:]]\r\n" +
            "u?\r\ntwo??\r\nchild-only/\r\nopened/*\r\n!opened/sub/\r\n!malformed[\r\n/a/b\r\n" +
            "/RoOt-MiXeD\r\n*.LoG\r\n/CaSe/**/FiLe\r\n" +
            "/escaped/\\A\r\n/positive/[A]\r\n/negative/[!A]\r\n" +
            "/escaped-lower/\\a\r\n/positive-lower/[a]\r\n/negative-lower/[!a]\r\n"
        let nested = "!keep.tmp\nignore.tmp\n/only\nlocal/file\n!x\n"
        let deeper = "*.tmp\n!keep.tmp\n"
        let mixedScope = "MiX/Inner"
        let mixedRules = "/SeCrEt?.DaT\n!/SeCrEt2.DaT\n"
        let exclude = "info-only\nfrom-info\n"
        let _ = Directory.CreateDirectory(work.ChildPath(".git/info"))
        let _ = Directory.CreateDirectory(work.ChildPath("nest/deep"))
        let _ = Directory.CreateDirectory(work.ChildPath("nest/child-only"))
        let _ = Directory.CreateDirectory(work.ChildPath("dir"))
        let _ = Directory.CreateDirectory(work.ChildPath("opened/sub"))
        let _ = Directory.CreateDirectory(work.ChildPath("opened/other"))
        let _ = Directory.CreateDirectory(work.ChildPath("trailing"))
        let _ = Directory.CreateDirectory(work.ChildPath(mixedScope))
        File.WriteAllText(work.ChildPath(".git/info/exclude"), exclude)
        File.WriteAllText(work.ChildPath(".gitignore"), root)
        File.WriteAllText(work.ChildPath("nest/.gitignore"), nested)
        File.WriteAllText(work.ChildPath("nest/deep/.gitignore"), deeper)
        File.WriteAllText(work.ChildPath("dir/.gitignore"), "!keep.tmp\n")
        File.WriteAllText(work.ChildPath("nest/dir"), "")
        File.WriteAllText(work.ChildPath("$mixedScope/.gitignore"), mixedRules)

        let files = List[GitIgnoreFile]([]GitIgnoreFile{
            GitIgnoreFile("dir", "!keep.tmp\n"),
            GitIgnoreFile(GlobPath.Normalize("nest\\deep", windowsSeparators: true), deeper),
            GitIgnoreFile("nest", nested), GitIgnoreFile("", root)
        })
        let paths = List[string]([]string{
            "loose.tmp", "loose.TMP", "dir/", "dir/keep.tmp", "nest/dir", "x", "nest/x",
            "only", "nest/only", "nest/deep/only", "nest/local/file", "outside/local/file",
            "nest/keep.tmp", "nest/ignore.tmp", "nest/deep/keep.tmp", "nest/deep/other.tmp",
            "info-only", "nest/info-only", "from-info", "walk/secret", "walk/a/b/secret",
            "once/a/secret", "once/a/b/secret", "trailing", "trailing/", "trailing/a", "cache/x", "a/cache/x",
            "#hash", "!bang", "!literal", "spaces", "escaped ", "bracea", "brace{a,b}",
            "posix4", "posixx", "ué", "twoé", "é/nested/x", "nest/child-only/file", "child-only",
            "opened/sub/keep", "opened/other/keep", "malformed[", "a/b",
            "root-mixed", "RoOt-MiXeD", "Example.log", "cAsE/child/FILE",
            "escaped/a", "escaped/A", "escaped/b", "positive/a", "positive/A", "positive/b",
            "negative/a", "negative/A", "negative/b",
            "escaped-lower/a", "escaped-lower/A", "positive-lower/a", "positive-lower/A",
            "negative-lower/a", "negative-lower/A",
            "$mixedScope/SeCrEt1.DaT", "$mixedScope/secret1.dat", "$mixedScope/SECRET2.DAT"
        })
        if !OperatingSystem.IsWindows() {
            let _ = Directory.CreateDirectory(work.ChildPath("scope\\name"))
            File.WriteAllText(work.ChildPath("a\\b"), "")
            File.WriteAllText(work.ChildPath("scope\\name/.gitignore"), "/private\n")
            files.Add(GitIgnoreFile("scope\\name", "/private\n"))
            paths.AddRange([]string{"a\\b", "scope\\name/private", "scope/name/private"})
        }
        let emptyExcludes = work.ChildPath("unused-global-excludes")
        let input = string.Join("\0", paths) + "\0"
        let scopeIndex = files.Count
        files.Add(GitIgnoreFile(mixedScope, mixedRules))
        for ignoreCase in []bool{false, true} {
            let mode = ignoreCase ? "true" : "false"
            // Send Git the on-disk spelling on every filesystem, but exercise the
            // matcher's folded scope lookup with a differently cased key.
            if ignoreCase { files[scopeIndex] = GitIgnoreFile("mIx/iNNER", mixedRules) }
            let warnings = List[string]()
            let matcher = GitIgnoreMatcher(files, exclude, ignoreCase: ignoreCase, warn: warnings.Add)
            let start = GitStart(work, []string{"-c", "core.ignoreCase=$mode", "-c", "core.excludesFile=$emptyExcludes",
                                 "check-ignore", "--stdin", "-v", "--no-index", "--non-matching", "-z"})
            let output = await RunGitAsync(start, input, token, 0)
            let records = output.Split('\0')
            Assert.Equal(paths.Count * 4 + 1, records.Length)
            for var index = 0; index < paths.Count; index++ {
                let path = paths[index]
                let pattern = records[index * 4 + 2]
                Assert.Equal(path, records[index * 4 + 3])
                let expected = pattern.Length != 0 && !pattern.StartsWith('!')
                let directory = Directory.Exists(work.ChildPath(path))
                Assert.True(expected == matcher.IsIgnored(path, directory),
                    "core.ignoreCase=$mode: expected ignored=$expected for '$path' (Git rule '$pattern')")
                if !path.Contains('\\') {
                    Assert.True(expected == matcher.IsIgnored(path.Replace('/', '\\'), directory, windowsSeparators: true),
                        "core.ignoreCase=$mode: Windows spelling of '$path'")
                }
            }
            Assert.Single(warnings)
        }

        File.Delete(work.ChildPath(".git/info/exclude"))
        for (rootRules, dirRules, gitDirectory) in [](string, string, string){
            ("", "*\n", "dir"),
            ("*\n!dir/\n", "", "dir"),
            ("dir/**\n", "", "dir/")
        } {
            let rules = List[GitIgnoreFile]()
            for (ruleDirectory, contents) in [](string, string){("", rootRules), ("dir/", dirRules)} {
                let ignoreFile = work.ChildPath("${ruleDirectory}.gitignore")
                if contents.Length == 0 { File.Delete(ignoreFile) }
                else {
                    File.WriteAllText(ignoreFile, contents)
                    rules.Add(GitIgnoreFile(ruleDirectory, contents))
                }
            }
            let matcher = GitIgnoreMatcher(rules)
            let start = GitStart(work, []string{"-c", "core.excludesFile=$emptyExcludes",
                                 "check-ignore", "--stdin", "-v", "--no-index", "--non-matching", "-z"})
            // Git can consult basename rules on an empty final component. Use its bare
            // directory lookup as the oracle for basename rules, and keep the slash for dir/**.
            let output = await RunGitAsync(start, "$gitDirectory\0dir/child\0", token, 0)
            let records = output.Split('\0')
            Assert.Equal(9, records.Length)
            for (index, path) in [](int32, string){(0, "dir/"), (1, "dir/child")} {
                let pattern = records[index * 4 + 2]
                let expected = pattern.Length != 0 && !pattern.StartsWith('!')
                Assert.True(expected == matcher.IsIgnored(path, isDirectory: index == 0),
                    "'$path' with root '$rootRules' and local '$dirRules': expected ignored=$expected (Git rule '$pattern')")
            }
        }
    }

    private func GitStart(work TestTempDirectory, args []string) ProcessStartInfo {
        let start = ProcessStartInfo{
            FileName: "git", WorkingDirectory: work.Path, UseShellExecute: false,
            RedirectStandardInput: true, RedirectStandardOutput: true, RedirectStandardError: true,
            StandardInputEncoding: UTF8Encoding(false), StandardOutputEncoding: Encoding.UTF8
        }
        for arg in args { start.ArgumentList.Add(arg) }
        for name in []string{"GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE",
                             "GIT_CONFIG_COUNT", "GIT_CONFIG_PARAMETERS"} {
            let _ = start.Environment.Remove(name)
        }
        start.Environment["GIT_CONFIG_NOSYSTEM"] = "1"
        start.Environment["GIT_CONFIG_GLOBAL"] = work.ChildPath("unused-global-config")
        return start
    }

    private async func RunGitAsync(start ProcessStartInfo, input string, token CancellationToken,
                                         expectedExit int32) Task[string] {
        using let git = Process.Start(start)!!
        try {
            let output = git.StandardOutput.ReadToEndAsync(token)
            let errors = git.StandardError.ReadToEndAsync(token)
            await git.StandardInput.WriteAsync(input.AsMemory(), token)
            git.StandardInput.Close()
            await git.WaitForExitAsync(token)
            let diagnostic = await errors
            Assert.True(git.ExitCode == expectedExit, "Git exited ${git.ExitCode}: $diagnostic")
            return await output
        } finally {
            if !git.HasExited {
                git.Kill(entireProcessTree: true)
                await git.WaitForExitAsync(CancellationToken.None)
            }
        }
    }
}
