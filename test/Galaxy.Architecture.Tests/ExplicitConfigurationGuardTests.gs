package Galaxy.Architecture.Tests

import Galaxy.Architecture.Metadata
import Galaxy.Testing.Common
import System
import System.IO
import System.Threading.Tasks
import Xunit

public class ExplicitConfigurationGuardTests {
    @Fact
    public async func DetectsEnvironmentReadsHomeLookupsAndDelegateLoads() Task {
        using let directory = TestTempDirectory("explicit-config")
        let output = await FixtureTools.Build("ExplicitConfigurationProbe", directory.ChildPath("build"))
        using let assembly = ManagedAssembly(Path.Combine(output, "ExplicitConfigurationProbe.dll"))
        let violations = ExplicitConfigurationGuard.Check(assembly)
        let report = string.Join("\n", violations)
        Assert.Equal(4, violations.Length)
        Assert.Contains("::Read accesses System.Environment::GetEnvironmentVariable", report, StringComparison.Ordinal)
        Assert.Contains("::Capture accesses System.Environment::GetEnvironmentVariable", report, StringComparison.Ordinal)
        Assert.Contains("::Profile accesses System.Environment::GetFolderPath", report, StringComparison.Ordinal)
        Assert.Contains("::Flag accesses System.Diagnostics.ProcessStartInfo::get_Environment", report, StringComparison.Ordinal)
    }
}
