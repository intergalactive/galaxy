package Galaxy.Architecture.Tests

import Galaxy.Architecture.Metadata
import Galaxy.Testing.Common
import System
import System.IO
import System.Threading.Tasks
import Xunit

public class ExplicitConfigFixtureHost : IAsyncLifetime {
    private let directory TestTempDirectory = TestTempDirectory("explicit-config-violations")
    private var violationsOutput string = ""
    private var spoofedOutput string = ""

    public async func InitializeAsync() Task {
        violationsOutput = await FixtureTools.Build("ExplicitConfigViolations", directory.ChildPath("violations"))
        spoofedOutput = await FixtureTools.Build("SpoofedEnvAccessor", directory.ChildPath("spoofed"))
    }

    public func OpenViolations() ManagedAssembly -> ManagedAssembly(Path.Combine(violationsOutput, "ExplicitConfigViolations.dll"))
    public func OpenSpoofed() ManagedAssembly -> ManagedAssembly(Path.Combine(spoofedOutput, "SpoofedEnvAccessor.dll"))

    public func DisposeAsync() Task {
        directory.Dispose()
        return Task.CompletedTask
    }
}

public class ExplicitConfigurationGuardTests : IClassFixture[ExplicitConfigFixtureHost] {
    private let fixture ExplicitConfigFixtureHost

    public init(fixture ExplicitConfigFixtureHost) {
        this.fixture = fixture
    }

    @Fact
    public func DirectEnvironmentAndSpecialFolderAccessesAreReportedWithoutFalsePositives() {
        using let assembly = fixture.OpenViolations()
        let violations = ExplicitConfigurationGuard.CheckAssembly(assembly)
        let report = string.Join("\n", violations)

        Assert.Contains(
            "ExplicitConfiguration: ExplicitConfigViolations|Fixture.ExplicitConfig.ExplicitConfigViolationsFixture|ReadGalaxyHome():String accesses System.Environment::GetEnvironmentVariable(String):String",
            report,
            StringComparison.Ordinal
        )
        Assert.Contains(
            "ExplicitConfiguration: ExplicitConfigViolations|Fixture.ExplicitConfig.ExplicitConfigViolationsFixture|ReadFlagWithTarget():String accesses System.Environment::GetEnvironmentVariable(String, System.EnvironmentVariableTarget):String",
            report,
            StringComparison.Ordinal
        )
        Assert.Contains(
            "ExplicitConfiguration: ExplicitConfigViolations|Fixture.ExplicitConfig.ExplicitConfigViolationsFixture|ReadAllVariables():System.Collections.IDictionary accesses System.Environment::GetEnvironmentVariables():System.Collections.IDictionary",
            report,
            StringComparison.Ordinal
        )
        Assert.Contains(
            "System.Environment::GetEnvironmentVariables(System.EnvironmentVariableTarget):System.Collections.IDictionary",
            report,
            StringComparison.Ordinal
        )
        Assert.Contains(
            "MutateProcessEnvironment():Void accesses System.Environment::SetEnvironmentVariable(String, String):Void",
            report,
            StringComparison.Ordinal
        )
        Assert.Contains(
            "ReadNativeEnvironment imports libc::getenv",
            report,
            StringComparison.Ordinal
        )
        Assert.Contains(
            "ExplicitConfiguration: ExplicitConfigViolations|Fixture.ExplicitConfig.ExplicitConfigViolationsFixture|ExpandPath():String accesses System.Environment::ExpandEnvironmentVariables(String):String",
            report,
            StringComparison.Ordinal
        )
        Assert.Contains(
            "ExplicitConfiguration: ExplicitConfigViolations|Fixture.ExplicitConfig.ExplicitConfigViolationsFixture|ReadUserProfile():String accesses System.Environment::GetFolderPath(System.Environment+SpecialFolder):String",
            report,
            StringComparison.Ordinal
        )
        Assert.Contains(
            "ExplicitConfiguration: ExplicitConfigViolations|Fixture.ExplicitConfig.ExplicitConfigViolationsFixture|ReadAppDataWithOption():String accesses System.Environment::GetFolderPath(System.Environment+SpecialFolder, System.Environment+SpecialFolderOption):String",
            report,
            StringComparison.Ordinal
        )
        Assert.Contains(
            "ExplicitConfiguration: ExplicitConfigViolations|Fixture.ExplicitConfig.ExplicitConfigViolationsFixture|ReadInsideAsyncAsync():System.Threading.Tasks.Task`1<String> accesses System.Environment::GetEnvironmentVariable(String):String",
            report,
            StringComparison.Ordinal
        )
        Assert.Contains(
            "ExplicitConfiguration: ExplicitConfigViolations|Fixture.ExplicitConfig.ExplicitConfigViolationsFixture|CaptureGetEnvironmentVariableDelegate():System.Func`2<String, String> accesses System.Environment::GetEnvironmentVariable(String):String",
            report,
            StringComparison.Ordinal
        )
        Assert.Contains(
            "ExplicitConfiguration: ExplicitConfigViolations|Fixture.ExplicitConfig.ExplicitConfigViolationsFixture|ReadProcessStartInfoEnvironment():String accesses System.Diagnostics.ProcessStartInfo::get_Environment():",
            report,
            StringComparison.Ordinal
        )
        Assert.Contains(
            "ExplicitConfiguration: ExplicitConfigViolations|Fixture.ExplicitConfig.ExplicitConfigViolationsFixture|ReadProcessStartInfoEnvironmentVariables():String accesses System.Diagnostics.ProcessStartInfo::get_EnvironmentVariables():",
            report,
            StringComparison.Ordinal
        )

        Assert.DoesNotContain("ReadAllowedKnob", report, StringComparison.Ordinal)
        Assert.DoesNotContain("ReadThreadId", report, StringComparison.Ordinal)
        Assert.Equal(13, violations.Length)
    }

    @Fact
    public func SpoofedAccessorTypeOutsideGalaxyBaseIsRejected() {
        using let assembly = fixture.OpenSpoofed()
        let violations = ExplicitConfigurationGuard.CheckAssembly(assembly)
        let report = string.Join("\n", violations)

        Assert.Contains(
            "ExplicitConfiguration: SpoofedEnvAccessor|Galaxy.Base.Configuration.EnvironmentKnobRegistry+ProcessEnvironmentSource|Read(String):String accesses System.Environment::GetEnvironmentVariable(String):String",
            report,
            StringComparison.Ordinal
        )
        Assert.Equal(1, violations.Length)
    }
}
