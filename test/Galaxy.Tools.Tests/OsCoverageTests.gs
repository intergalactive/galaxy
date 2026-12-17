package Galaxy.Tools.Tests

import Galaxy.Testing.Common
import Galaxy.Tools.OsCoverage
import System
import System.IO
import System.Threading.Tasks
import Xunit

public class OsCoverageTests {
    private const TrxNs string = "http://microsoft.com/schemas/VisualStudio/TeamTest/2010"

    @Fact
    public func FailsWhenLinuxOnlyTestIsOsGatedSkippedOnEveryLeg() {
        using let temp = TestTempDirectory("os-cov-uncovered")
        let macTrx = temp.ChildPath("results-osx-arm64.trx")
        let winTrx = temp.ChildPath("results-win-x64.trx")

        File.WriteAllText(
            macTrx,
            BuildTrx(
                "<?xml version=\"1.0\" encoding=\"utf-8\"?>\n" +
                "<TestRun xmlns=\"$TrxNs\">\n" +
                "  <Results>\n" +
                "    <UnitTestResult testId=\"1\" testName=\"Galaxy.Tests.LinuxOnlyFact\" outcome=\"NotExecuted\">\n" +
                "      <Output><ErrorInfo><Message>[os-gated:Linux] Requires Linux kernel.</Message></ErrorInfo></Output>\n" +
                "    </UnitTestResult>\n" +
                "    <UnitTestResult testId=\"2\" testName=\"Galaxy.Tests.MacOnlyFact\" outcome=\"Passed\" />\n" +
                "  </Results>\n" +
                "</TestRun>\n"
            )
        )

        File.WriteAllText(
            winTrx,
            BuildTrx(
                "<?xml version=\"1.0\" encoding=\"utf-8\"?>\n" +
                "<TestRun xmlns=\"$TrxNs\">\n" +
                "  <Results>\n" +
                "    <UnitTestResult testId=\"1\" testName=\"Galaxy.Tests.LinuxOnlyFact\" outcome=\"NotExecuted\">\n" +
                "      <Output><StdOut>[os-gated:Linux] Requires Linux kernel.</StdOut></Output>\n" +
                "    </UnitTestResult>\n" +
                "    <UnitTestResult testId=\"2\" testName=\"Galaxy.Tests.MacOnlyFact\" outcome=\"NotExecuted\">\n" +
                "      <Output><ErrorInfo><Message>[os-gated:MacOS] Requires macOS.</Message></ErrorInfo></Output>\n" +
                "    </UnitTestResult>\n" +
                "  </Results>\n" +
                "</TestRun>\n"
            )
        )

        let report = OsCoverageChecker.AnalyzePaths([]string{temp.Path})
        Assert.False(report.IsSuccess)
        Assert.Equal(2, report.TrxFileCount)
        Assert.Single(report.CoveredTests)
        Assert.Equal("Galaxy.Tests.MacOnlyFact", report.CoveredTests[0].TestKey)
        Assert.Single(report.UncoveredTests)
        Assert.Equal("Galaxy.Tests.LinuxOnlyFact", report.UncoveredTests[0].TestKey)

        let formatted = OsCoverageChecker.FormatReport(report)
        Assert.Contains("Galaxy.Tests.LinuxOnlyFact", formatted, StringComparison.Ordinal)
        Assert.Contains("[os-gated:Linux]", formatted, StringComparison.Ordinal)
    }

    @Fact
    public func PassesWhenEveryOsGatedTestExecutesOnAtLeastOneLegIncludingTheories() {
        using let temp = TestTempDirectory("os-cov-covered")
        let linuxTrx = temp.ChildPath("results-linux-x64.trx")
        let macTrx = temp.ChildPath("results-osx-arm64.trx")
        let winTrx = temp.ChildPath("results-win-x64.trx")

        File.WriteAllText(
            linuxTrx,
            "<?xml version=\"1.0\" encoding=\"utf-8\"?>\n" +
            "<TestRun xmlns=\"$TrxNs\">\n" +
            "  <Results>\n" +
            "    <UnitTestResult testId=\"t-linux\" testName=\"Galaxy.Tests.LinuxOnly\" outcome=\"Passed\" />\n" +
            "    <UnitTestResult testId=\"t-mac\" testName=\"Galaxy.Tests.MacOnly\" outcome=\"NotExecuted\">\n" +
            "      <Output><ErrorInfo><Message>[os-gated:MacOS] macOS only.</Message></ErrorInfo></Output>\n" +
            "    </UnitTestResult>\n" +
            "    <UnitTestResult testId=\"t-win\" testName=\"Galaxy.Tests.WindowsOnly\" outcome=\"NotExecuted\">\n" +
            "      <Output><ErrorInfo><Message>[os-gated:Windows] Windows only.</Message></ErrorInfo></Output>\n" +
            "    </UnitTestResult>\n" +
            "    <UnitTestResult testId=\"t-unix-1\" testName=\"Galaxy.Tests.UnixTheory(value: 1)\" outcome=\"Passed\" />\n" +
            "    <UnitTestResult testId=\"t-unix-2\" testName=\"Galaxy.Tests.UnixTheory(value: 2)\" outcome=\"Passed\" />\n" +
            "  </Results>\n" +
            "  <TestDefinitions>\n" +
            "    <UnitTest id=\"t-unix-1\" name=\"Galaxy.Tests.UnixTheory(value: 1)\">\n" +
            "      <TestMethod className=\"Galaxy.Tests\" name=\"UnixTheory\" />\n" +
            "    </UnitTest>\n" +
            "    <UnitTest id=\"t-unix-2\" name=\"Galaxy.Tests.UnixTheory(value: 2)\">\n" +
            "      <TestMethod className=\"Galaxy.Tests\" name=\"UnixTheory\" />\n" +
            "    </UnitTest>\n" +
            "  </TestDefinitions>\n" +
            "</TestRun>\n"
        )

        File.WriteAllText(
            macTrx,
            "<?xml version=\"1.0\" encoding=\"utf-8\"?>\n" +
            "<TestRun xmlns=\"$TrxNs\">\n" +
            "  <Results>\n" +
            "    <UnitTestResult testId=\"t-linux\" testName=\"Galaxy.Tests.LinuxOnly\" outcome=\"NotExecuted\">\n" +
            "      <Output><ErrorInfo><Message>[os-gated:Linux] Linux only.</Message></ErrorInfo></Output>\n" +
            "    </UnitTestResult>\n" +
            "    <UnitTestResult testId=\"t-mac\" testName=\"Galaxy.Tests.MacOnly\" outcome=\"Passed\" />\n" +
            "    <UnitTestResult testId=\"t-win\" testName=\"Galaxy.Tests.WindowsOnly\" outcome=\"NotExecuted\">\n" +
            "      <Output><ErrorInfo><Message>[os-gated:Windows] Windows only.</Message></ErrorInfo></Output>\n" +
            "    </UnitTestResult>\n" +
            "    <UnitTestResult testId=\"t-unix-1\" testName=\"Galaxy.Tests.UnixTheory(value: 1)\" outcome=\"Passed\" />\n" +
            "  </Results>\n" +
            "</TestRun>\n"
        )

        File.WriteAllText(
            winTrx,
            "<?xml version=\"1.0\" encoding=\"utf-8\"?>\n" +
            "<TestRun xmlns=\"$TrxNs\">\n" +
            "  <Results>\n" +
            "    <UnitTestResult testId=\"t-linux\" testName=\"Galaxy.Tests.LinuxOnly\" outcome=\"NotExecuted\">\n" +
            "      <Output><ErrorInfo><Message>[os-gated:Linux] Linux only.</Message></ErrorInfo></Output>\n" +
            "    </UnitTestResult>\n" +
            "    <UnitTestResult testId=\"t-mac\" testName=\"Galaxy.Tests.MacOnly\" outcome=\"NotExecuted\">\n" +
            "      <Output><ErrorInfo><Message>[os-gated:MacOS] macOS only.</Message></ErrorInfo></Output>\n" +
            "    </UnitTestResult>\n" +
            "    <UnitTestResult testId=\"t-win\" testName=\"Galaxy.Tests.WindowsOnly\" outcome=\"Failed\" />\n" +
            "    <UnitTestResult testId=\"t-unix\" testName=\"Galaxy.Tests.UnixTheory\" outcome=\"NotExecuted\">\n" +
            "      <Output><ErrorInfo><Message>[os-gated:Unix] Unix only.</Message></ErrorInfo></Output>\n" +
            "    </UnitTestResult>\n" +
            "  </Results>\n" +
            "  <TestDefinitions>\n" +
            "    <UnitTest id=\"t-unix\" name=\"Galaxy.Tests.UnixTheory\">\n" +
            "      <TestMethod className=\"Galaxy.Tests\" name=\"UnixTheory\" />\n" +
            "    </UnitTest>\n" +
            "  </TestDefinitions>\n" +
            "</TestRun>\n"
        )

        let report = OsCoverageChecker.AnalyzePaths([]string{temp.Path})
        Assert.True(report.IsSuccess, OsCoverageChecker.FormatReport(report))
        Assert.Equal(3, report.TrxFileCount)
        Assert.Equal(4, report.CoveredTests.Length)
        Assert.Empty(report.UncoveredTests)
    }

    @Fact
    public func FailsWhenNoTrxFilesAreFound() {
        using let temp = TestTempDirectory("os-cov-empty")
        let report = OsCoverageChecker.AnalyzePaths([]string{temp.Path})
        Assert.False(report.IsSuccess)
        Assert.NotEmpty(report.Errors)
    }

    @Fact
    public func SeparatesSameMethodNameAcrossDifferentTestAssembliesAndNormalizesWindowsPaths() {
        using let temp = TestTempDirectory("os-cov-assemblies")
        let linuxTrx = temp.ChildPath("linux.trx")
        let winTrx = temp.ChildPath("win.trx")

        File.WriteAllText(
            linuxTrx,
            "<?xml version=\"1.0\" encoding=\"utf-8\"?>\n" +
            "<TestRun xmlns=\"$TrxNs\">\n" +
            "  <Results>\n" +
            "    <UnitTestResult testId=\"a1\" testName=\"Shared.Tests.PlatformCheck\" outcome=\"Passed\" />\n" +
            "    <UnitTestResult testId=\"b1\" testName=\"Shared.Tests.PlatformCheck\" outcome=\"NotExecuted\">\n" +
            "      <Output><ErrorInfo><Message>[os-gated:Windows] AssemblyB Windows only.</Message></ErrorInfo></Output>\n" +
            "    </UnitTestResult>\n" +
            "  </Results>\n" +
            "  <TestDefinitions>\n" +
            "    <UnitTest id=\"a1\" name=\"Shared.Tests.PlatformCheck\" storage=\"/work/assemblya.dll\">\n" +
            "      <TestMethod codeBase=\"/work/AssemblyA.dll\" className=\"Shared.Tests\" name=\"PlatformCheck\" />\n" +
            "    </UnitTest>\n" +
            "    <UnitTest id=\"b1\" name=\"Shared.Tests.PlatformCheck\" storage=\"/work/assemblyb.dll\">\n" +
            "      <TestMethod codeBase=\"/work/AssemblyB.dll\" className=\"Shared.Tests\" name=\"PlatformCheck\" />\n" +
            "    </UnitTest>\n" +
            "  </TestDefinitions>\n" +
            "</TestRun>\n"
        )

        File.WriteAllText(
            winTrx,
            "<?xml version=\"1.0\" encoding=\"utf-8\"?>\n" +
            "<TestRun xmlns=\"$TrxNs\">\n" +
            "  <Results>\n" +
            "    <UnitTestResult testId=\"a2\" testName=\"Shared.Tests.PlatformCheck\" outcome=\"NotExecuted\">\n" +
            "      <Output><ErrorInfo><Message>[os-gated:Linux] AssemblyA Linux only.</Message></ErrorInfo></Output>\n" +
            "    </UnitTestResult>\n" +
            "  </Results>\n" +
            "  <TestDefinitions>\n" +
            "    <UnitTest id=\"a2\" name=\"Shared.Tests.PlatformCheck\" storage=\"d:\\work\\assemblya.dll\">\n" +
            "      <TestMethod codeBase=\"D:\\work\\AssemblyA.dll\" className=\"Shared.Tests\" name=\"PlatformCheck\" />\n" +
            "    </UnitTest>\n" +
            "  </TestDefinitions>\n" +
            "</TestRun>\n"
        )

        let report = OsCoverageChecker.AnalyzePaths([]string{temp.Path})
        Assert.False(report.IsSuccess)
        Assert.Single(report.CoveredTests)
        Assert.Equal("assemblya::Shared.Tests.PlatformCheck", report.CoveredTests[0].TestKey)
        Assert.Single(report.UncoveredTests)
        Assert.Equal("assemblyb::Shared.Tests.PlatformCheck", report.UncoveredTests[0].TestKey)
    }

    @Fact
    public func ReconcilesMixedAssemblyMetadataWhenUnambiguous() {
        using let temp = TestTempDirectory("os-cov-mixed-meta")
        let qualifiedTrx = temp.ChildPath("linux.trx")
        let unqualifiedTrx = temp.ChildPath("win.trx")

        File.WriteAllText(
            qualifiedTrx,
            "<?xml version=\"1.0\" encoding=\"utf-8\"?>\n" +
            "<TestRun xmlns=\"$TrxNs\">\n" +
            "  <Results>\n" +
            "    <UnitTestResult testId=\"t-win\" testName=\"Galaxy.Tests.WindowsOnly\" outcome=\"NotExecuted\">\n" +
            "      <Output><ErrorInfo><Message>[os-gated:Windows] Windows only.</Message></ErrorInfo></Output>\n" +
            "    </UnitTestResult>\n" +
            "  </Results>\n" +
            "  <TestDefinitions>\n" +
            "    <UnitTest id=\"t-win\" name=\"Galaxy.Tests.WindowsOnly\" storage=\"/work/galaxy.base.tests.dll\">\n" +
            "      <TestMethod codeBase=\"/work/Galaxy.Base.Tests.dll\" className=\"Galaxy.Tests\" name=\"WindowsOnly\" />\n" +
            "    </UnitTest>\n" +
            "  </TestDefinitions>\n" +
            "</TestRun>\n"
        )

        // Second TRX omits TestDefinitions/assembly metadata; matches unambiguously by testId/method name.
        File.WriteAllText(
            unqualifiedTrx,
            "<?xml version=\"1.0\" encoding=\"utf-8\"?>\n" +
            "<TestRun xmlns=\"$TrxNs\">\n" +
            "  <Results>\n" +
            "    <UnitTestResult testId=\"t-win\" testName=\"Galaxy.Tests.WindowsOnly\" outcome=\"Passed\" />\n" +
            "  </Results>\n" +
            "</TestRun>\n"
        )

        let report = OsCoverageChecker.AnalyzePaths([]string{temp.Path})
        Assert.True(report.IsSuccess, OsCoverageChecker.FormatReport(report))
        Assert.Single(report.CoveredTests)
        Assert.Equal("galaxy.base.tests::Galaxy.Tests.WindowsOnly", report.CoveredTests[0].TestKey)
        Assert.Empty(report.UncoveredTests)
    }

    @Fact
    public func ReportsAmbiguityErrorWhenUnqualifiedResultMatchesMultipleAssemblies() {
        using let temp = TestTempDirectory("os-cov-ambiguous")
        let qualifiedTrx = temp.ChildPath("linux.trx")
        let ambiguousWinTrx = temp.ChildPath("win.trx")

        File.WriteAllText(
            qualifiedTrx,
            "<?xml version=\"1.0\" encoding=\"utf-8\"?>\n" +
            "<TestRun xmlns=\"$TrxNs\">\n" +
            "  <Results>\n" +
            "    <UnitTestResult testId=\"a-id\" testName=\"Shared.Tests.WindowsCheck\" outcome=\"NotExecuted\">\n" +
            "      <Output><ErrorInfo><Message>[os-gated:Windows] AssemblyA Windows only.</Message></ErrorInfo></Output>\n" +
            "    </UnitTestResult>\n" +
            "    <UnitTestResult testId=\"b-id\" testName=\"Shared.Tests.WindowsCheck\" outcome=\"NotExecuted\">\n" +
            "      <Output><ErrorInfo><Message>[os-gated:Windows] AssemblyB Windows only.</Message></ErrorInfo></Output>\n" +
            "    </UnitTestResult>\n" +
            "  </Results>\n" +
            "  <TestDefinitions>\n" +
            "    <UnitTest id=\"a-id\" name=\"Shared.Tests.WindowsCheck\" storage=\"/work/assemblya.dll\">\n" +
            "      <TestMethod codeBase=\"/work/AssemblyA.dll\" className=\"Shared.Tests\" name=\"WindowsCheck\" />\n" +
            "    </UnitTest>\n" +
            "    <UnitTest id=\"b-id\" name=\"Shared.Tests.WindowsCheck\" storage=\"/work/assemblyb.dll\">\n" +
            "      <TestMethod codeBase=\"/work/AssemblyB.dll\" className=\"Shared.Tests\" name=\"WindowsCheck\" />\n" +
            "    </UnitTest>\n" +
            "  </TestDefinitions>\n" +
            "</TestRun>\n"
        )

        File.WriteAllText(
            ambiguousWinTrx,
            "<?xml version=\"1.0\" encoding=\"utf-8\"?>\n" +
            "<TestRun xmlns=\"$TrxNs\">\n" +
            "  <Results>\n" +
            "    <UnitTestResult testId=\"unknown-id\" testName=\"Shared.Tests.WindowsCheck\" outcome=\"Passed\" />\n" +
            "  </Results>\n" +
            "</TestRun>\n"
        )

        let report = OsCoverageChecker.AnalyzePaths([]string{temp.Path})
        Assert.False(report.IsSuccess)
        Assert.Contains(report.Errors, e -> e.Contains("Ambiguous unqualified test result", StringComparison.Ordinal))
        Assert.Equal(2, report.UncoveredTests.Length)
    }

    @Fact
    public async func CliReturnsNonZeroForUncoveredTestAndZeroWhenCovered() Task {
        using let temp = TestTempDirectory("os-cov-cli")
        let leg1 = temp.ChildPath("leg1.trx")
        let leg2 = temp.ChildPath("leg2.trx")

        File.WriteAllText(
            leg1,
            "<?xml version=\"1.0\" encoding=\"utf-8\"?>\n" +
            "<TestRun xmlns=\"$TrxNs\">\n" +
            "  <Results>\n" +
            "    <UnitTestResult testId=\"1\" testName=\"Galaxy.Tests.WindowsOnly\" outcome=\"NotExecuted\">\n" +
            "      <Output><ErrorInfo><Message>[os-gated:Windows] Windows only.</Message></ErrorInfo></Output>\n" +
            "    </UnitTestResult>\n" +
            "  </Results>\n" +
            "</TestRun>\n"
        )

        let toolDll = typeof(OsCoverageChecker).Assembly.Location

        let failOpts = ChildProcessOptions(RepoPaths.ResolveDotnetPath())
        failOpts.Arguments.Add(toolDll)
        failOpts.Arguments.Add("--trx-dir")
        failOpts.Arguments.Add(temp.Path)
        let failResult = await ChildProcessRunner.RunAsync(failOpts)
        Assert.Equal(1, failResult.ExitCode)
        Assert.Contains("Galaxy.Tests.WindowsOnly", failResult.StderrUtf8, StringComparison.Ordinal)

        File.WriteAllText(
            leg2,
            "<?xml version=\"1.0\" encoding=\"utf-8\"?>\n" +
            "<TestRun xmlns=\"$TrxNs\">\n" +
            "  <Results>\n" +
            "    <UnitTestResult testId=\"1\" testName=\"Galaxy.Tests.WindowsOnly\" outcome=\"Passed\" />\n" +
            "  </Results>\n" +
            "</TestRun>\n"
        )

        let passOpts = ChildProcessOptions(RepoPaths.ResolveDotnetPath())
        passOpts.Arguments.Add(toolDll)
        passOpts.Arguments.Add("--trx-dir")
        passOpts.Arguments.Add(temp.Path)
        let passResult = await ChildProcessRunner.RunAsync(passOpts)
        Assert.Equal(0, passResult.ExitCode)
        Assert.Contains("1 covered OS-gated test(s)", passResult.StdoutUtf8, StringComparison.Ordinal)
    }

    private func BuildTrx(xml string) string -> xml
}
