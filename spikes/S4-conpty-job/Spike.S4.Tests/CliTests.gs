package Spike.S4.Tests

import Galaxy.Testing.Common
import System.Threading.Tasks
import Xunit

public class CliTests : IClassFixture[BuildFixture] {
    private let fixture BuildFixture

    public init(fixture BuildFixture) {
        this.fixture = fixture
    }

    @Fact
    public func IlcCompileAndILLinkProduceCleanArtifacts() {
        fixture.CheckArtifacts()
    }

    @OsFact(TestOs.Windows, "Windows ConPTY and Job Objects require Windows")
    public func CmdAndPowerShellStreamAndObserveResize() Task -> fixture.VerifyBothAsync("shells")

    @OsFact(TestOs.Windows, "Windows ConPTY and Job Objects require Windows")
    public func ChildReceivesExactEnvironmentAndWorkingDirectory() Task -> fixture.VerifyBothAsync("context")

    @OsFact(TestOs.Windows, "Windows ConPTY and Job Objects require Windows")
    public func NoPipedConsoleOrVisibleConPtyWindow() Task -> fixture.VerifyBothAsync("window")

    @OsFact(TestOs.Windows, "Windows ConPTY and Job Objects require Windows")
    public func ClosingJobAloneKillsRootAndGrandchild() Task -> fixture.VerifyBothAsync("close-job")

    @OsFact(TestOs.Windows, "Windows ConPTY and Job Objects require Windows")
    public func TerminateJobKillsRootAndGrandchild() Task -> fixture.VerifyBothAsync("terminate-job")

    @OsFact(TestOs.Windows, "Windows ConPTY and Job Objects require Windows")
    public func TaskKillTreeExitsBeforeFiveSecondDeadline() Task -> fixture.VerifyBothAsync("taskkill")

    @OsFact(TestOs.Windows, "Windows ConPTY and Job Objects require Windows")
    public func HundredCyclesPerBackendReturnToHandleBaseline() Task -> fixture.VerifyBothAsync("handles")
}
