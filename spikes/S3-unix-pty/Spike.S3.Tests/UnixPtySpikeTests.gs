package Spike.S3.Tests

import Galaxy.Testing.Common
import Spike.S3.UnixPty
import System
import System.IO
import System.Reflection
import System.Threading.Tasks
import Xunit

public class UnixPtySpikeTests : IClassFixture[NativeAotSpikeFixture] {
    private let aotFixture NativeAotSpikeFixture

    public init(aotFixture NativeAotSpikeFixture) {
        this.aotFixture = aotFixture
    }

    @Fact
    public func UnixPty_PlatformGuard_MatchesHostOs() {
        let expected = OperatingSystem.IsLinux() || OperatingSystem.IsMacOS()
        Assert.Equal(expected, UnixPtySession.IsSupported)

        if OperatingSystem.IsWindows() {
            let options = UnixPtyOptions("/bin/sh", Environment.CurrentDirectory)
            let _ = Assert.Throws[PlatformNotSupportedException](() -> {
                let _ = UnixPtySession.Start(options)
            })
        }
    }

    @Fact
    public func SpikeS3Assembly_EnforcesProductTrimAndAotAnalyzers() {
        let asm = typeof(UnixPtySession).Assembly
        Assert.Equal("True", FindAssemblyMetadata(asm, "IsTrimmable"))
        Assert.Equal("True", FindAssemblyMetadata(asm, "IsAotCompatible"))
    }

    @Fact
    public func KernelIdentityProperties_CannotBeReassignedByCallers() {
        let sessionType = typeof(UnixPtySession)
        Assert.False(sessionType.GetProperty("ProcessId")!!.CanWrite)
        Assert.False(sessionType.GetProperty("ProcessGroupId")!!.CanWrite)
    }

    @OsFact(TestOs.Unix, "Unix @LibraryImport PTY bindings require Linux or macOS.")
    public func Jit_LibraryImportBindings_SetLastErrorUtf8AndWinSizeRoundTrip() {
        using let temp = TestTempDirectory("s3-jit-libimport")
        SpikeS3AcceptanceChecks.VerifyLibraryImportBindings(temp.Path)
    }

    @OsFact(TestOs.Unix, "Unix @LibraryImport PTY bindings require Linux or macOS.")
    public async func Aot_LibraryImportBindings_SetLastErrorUtf8AndWinSizeRoundTrip() Task {
        using let temp = TestTempDirectory("s3-aot-libimport")
        let result = await aotFixture.RunAotCommandAsync("--verify-library-import", temp.Path)
        Assert.Contains("PASS:library-import", result.StdoutUtf8, StringComparison.Ordinal)
    }

    @OsFact(TestOs.Unix, "Unix PTY tty/stty check requires Linux or macOS.")
    public async func Jit_TtyPrintsSlavePath_SttyPrints40x120_OutputStreamsThroughMaster() Task {
        using let temp = TestTempDirectory("s3-jit-tty")
        await SpikeS3AcceptanceChecks.VerifyTtyAndSttySizeAsync(temp.Path)
    }

    @OsFact(TestOs.Unix, "Unix PTY tty/stty check requires Linux or macOS.")
    public async func Aot_TtyPrintsSlavePath_SttyPrints40x120_OutputStreamsThroughMaster() Task {
        using let temp = TestTempDirectory("s3-aot-tty")
        let result = await aotFixture.RunAotCommandAsync("--verify-tty-stty", temp.Path)
        Assert.Contains("PASS:tty-stty", result.StdoutUtf8, StringComparison.Ordinal)
    }

    @OsFact(TestOs.Unix, "Unix PTY slave lifetime requires Linux or macOS.")
    public async func Jit_RootExitsBeforeDelayedDescendantOutput_DrainsThroughEof() Task {
        using let temp = TestTempDirectory("s3-jit-delayed")
        await SpikeS3AcceptanceChecks.VerifyDelayedDescendantOutputAsync(temp.Path)
    }

    @OsFact(TestOs.Unix, "Unix PTY slave lifetime requires Linux or macOS.")
    public async func Aot_RootExitsBeforeDelayedDescendantOutput_DrainsThroughEof() Task {
        using let temp = TestTempDirectory("s3-aot-delayed")
        let result = await aotFixture.RunAotCommandAsync("--verify-delayed-output", temp.Path)
        Assert.Contains("PASS:delayed-output", result.StdoutUtf8, StringComparison.Ordinal)
    }

    @OsFact(TestOs.Unix, "Unix PTY env and cwd check requires Linux or macOS.")
    public async func Jit_EnvIsCleanExactTermColumnsLines_PwdPrintsExplicitCwd() Task {
        using let temp = TestTempDirectory("s3-jit-env-cwd")
        await SpikeS3AcceptanceChecks.VerifyCleanEnvAndExplicitCwdAsync(temp.Path)
    }

    @OsFact(TestOs.Unix, "Unix PTY env and cwd check requires Linux or macOS.")
    public async func Aot_EnvIsCleanExactTermColumnsLines_PwdPrintsExplicitCwd() Task {
        using let temp = TestTempDirectory("s3-aot-env-cwd")
        let result = await aotFixture.RunAotCommandAsync("--verify-env-cwd", temp.Path)
        Assert.Contains("PASS:env-cwd", result.StdoutUtf8, StringComparison.Ordinal)
    }

    @OsFact(TestOs.Linux, "Linux /proc/<pid>/oom_score_adj check is Linux-only.")
    public async func Jit_Linux_ChildOomScoreAdjIsStrictlyGreaterThanParent() Task {
        using let temp = TestTempDirectory("s3-jit-oom")
        await SpikeS3AcceptanceChecks.VerifyLinuxOomScoreAdjAsync(temp.Path)
    }

    @OsFact(TestOs.Linux, "Linux /proc/<pid>/oom_score_adj check is Linux-only.")
    public async func Aot_Linux_ChildOomScoreAdjIsStrictlyGreaterThanParent() Task {
        using let temp = TestTempDirectory("s3-aot-oom")
        let result = await aotFixture.RunAotCommandAsync("--verify-oom-score", temp.Path)
        Assert.Contains("PASS:oom-score", result.StdoutUtf8, StringComparison.Ordinal)
    }

    @OsFact(TestOs.Unix, "Unix PTY Ctrl-C (ETX) interrupt check requires Linux or macOS.")
    public async func Jit_CtrlCOnMasterInterruptsForegroundJob() Task {
        using let temp = TestTempDirectory("s3-jit-ctrlc")
        await SpikeS3AcceptanceChecks.VerifyCtrlCInterruptsForegroundJobAsync(temp.Path)
    }

    @OsFact(TestOs.Unix, "Unix PTY Ctrl-C (ETX) interrupt check requires Linux or macOS.")
    public async func Aot_CtrlCOnMasterInterruptsForegroundJob() Task {
        using let temp = TestTempDirectory("s3-aot-ctrlc")
        let result = await aotFixture.RunAotCommandAsync("--verify-ctrl-c", temp.Path)
        Assert.Contains("PASS:ctrl-c", result.StdoutUtf8, StringComparison.Ordinal)
    }

    @OsFact(TestOs.Unix, "Unix process group signaling requires Linux or macOS.")
    public async func Jit_GracefulTeardownSendsSigtermOnceToRootAndChild() Task {
        using let temp = TestTempDirectory("s3-jit-single-term")
        await SpikeS3AcceptanceChecks.VerifySingleSigtermAsync(temp.Path)
    }

    @OsFact(TestOs.Unix, "Unix process group signaling requires Linux or macOS.")
    public async func Aot_GracefulTeardownSendsSigtermOnceToRootAndChild() Task {
        using let temp = TestTempDirectory("s3-aot-single-term")
        let result = await aotFixture.RunAotCommandAsync("--verify-single-sigterm", temp.Path)
        Assert.Contains("PASS:single-sigterm", result.StdoutUtf8, StringComparison.Ordinal)
    }

    @OsFact(TestOs.Linux, "Identity-bound signaling of escaped jobs requires Linux pidfds.")
    public async func Jit_EscapedDescendantRejectsStaleIdentityAndReceivesTermThenKill() Task {
        using let temp = TestTempDirectory("s3-jit-escaped")
        await SpikeS3AcceptanceChecks.VerifyLinuxEscapedDescendantAsync(temp.Path)
    }

    @OsFact(TestOs.Linux, "Identity-bound signaling of escaped jobs requires Linux pidfds.")
    public async func Aot_EscapedDescendantRejectsStaleIdentityAndReceivesTermThenKill() Task {
        using let temp = TestTempDirectory("s3-aot-escaped")
        let result = await aotFixture.RunAotCommandAsync("--verify-escaped-descendant", temp.Path)
        Assert.Contains("PASS:escaped-descendant", result.StdoutUtf8, StringComparison.Ordinal)
    }

    @OsFact(TestOs.Linux, "Late same-group child SIGTERM delivery requires Linux pidfds.")
    public async func Jit_LateSameGroupChildForkedInSigtermHandler_ReceivesOneSigtermAndExitsGracefully() Task {
        using let temp = TestTempDirectory("s3-jit-late-same-group")
        await SpikeS3AcceptanceChecks.VerifyLateSameGroupChildReceivesSigtermOnceAsync(temp.Path)
    }

    @OsFact(TestOs.Linux, "Late same-group child SIGTERM delivery requires Linux pidfds.")
    public async func Aot_LateSameGroupChildForkedInSigtermHandler_ReceivesOneSigtermAndExitsGracefully() Task {
        using let temp = TestTempDirectory("s3-aot-late-same-group")
        let result = await aotFixture.RunAotCommandAsync("--verify-late-same-group-term", temp.Path)
        Assert.Contains("PASS:late-same-group-term", result.StdoutUtf8, StringComparison.Ordinal)
    }

    @OsFact(TestOs.Linux, "Identity-bound SIGTERM requires Linux pidfds.")
    public async func Jit_ChildForkedBetweenSnapshotAndDispatch_ReceivesOneSigterm() Task {
        using let temp = TestTempDirectory("s3-jit-snapshot-gap")
        await SpikeS3AcceptanceChecks.VerifyForkBetweenSnapshotAndSignalAsync(temp.Path)
    }

    @OsFact(TestOs.Linux, "Identity-bound SIGTERM requires Linux pidfds.")
    public async func Aot_ChildForkedBetweenSnapshotAndDispatch_ReceivesOneSigterm() Task {
        using let temp = TestTempDirectory("s3-aot-snapshot-gap")
        let result = await aotFixture.RunAotCommandAsync("--verify-snapshot-gap", temp.Path)
        Assert.Contains("PASS:snapshot-gap", result.StdoutUtf8, StringComparison.Ordinal)
    }

    @OsFact(TestOs.Unix, "The reserved-group fallback is Unix-only.")
    public async func Jit_FallbackDoesNotRepeatGroupTermForSnapshotGapRecipient() Task {
        using let temp = TestTempDirectory("s3-jit-fallback-term")
        await SpikeS3AcceptanceChecks.VerifyFallbackDoesNotRepeatGroupTermAsync(temp.Path)
    }

    @OsFact(TestOs.Unix, "The reserved-group fallback is Unix-only.")
    public async func Aot_FallbackDoesNotRepeatGroupTermForSnapshotGapRecipient() Task {
        using let temp = TestTempDirectory("s3-aot-fallback-term")
        let result = await aotFixture.RunAotCommandAsync("--verify-fallback-term", temp.Path)
        Assert.Contains("PASS:fallback-term", result.StdoutUtf8, StringComparison.Ordinal)
    }

    @OsFact(TestOs.Linux, "Identity-bound late TERM requires Linux pidfds.")
    public async func Jit_DescendantHandoffDoesNotShortenGrace() Task {
        using let temp = TestTempDirectory("s3-jit-grace-handoff")
        await SpikeS3AcceptanceChecks.VerifyGraceSurvivesDescendantHandoffAsync(temp.Path)
    }

    @OsFact(TestOs.Linux, "Identity-bound late TERM requires Linux pidfds.")
    public async func Aot_DescendantHandoffDoesNotShortenGrace() Task {
        using let temp = TestTempDirectory("s3-aot-grace-handoff")
        let result = await aotFixture.RunAotCommandAsync("--verify-grace-handoff", temp.Path)
        Assert.Contains("PASS:grace-handoff", result.StdoutUtf8, StringComparison.Ordinal)
    }

    @OsFact(TestOs.Unix, "Escaped job cleanup-failure regression requires Linux or macOS.")
    public async func Jit_EscapedDescendantWithoutPidfd_SurfacesCleanupFailureAndPreservesReservation() Task {
        using let temp = TestTempDirectory("s3-jit-escaped-failure")
        await SpikeS3AcceptanceChecks.VerifyEscapedDescendantSurfacesCleanupFailureAsync(temp.Path)
    }

    @OsFact(TestOs.Unix, "Escaped job cleanup-failure regression requires Linux or macOS.")
    public async func Aot_EscapedDescendantWithoutPidfd_SurfacesCleanupFailureAndPreservesReservation() Task {
        using let temp = TestTempDirectory("s3-aot-escaped-failure")
        let result = await aotFixture.RunAotCommandAsync("--verify-escaped-cleanup-failure", temp.Path)
        Assert.Contains("PASS:escaped-cleanup-failure", result.StdoutUtf8, StringComparison.Ordinal)
    }

    @OsFact(TestOs.Unix, "Unix PTY process-group teardown check requires Linux or macOS.")
    public async func Jit_GracefulThenForcedTeardown_WithInjectedClock_KillsAllDescendantsAndLeavesZeroZombies() Task {
        using let temp = TestTempDirectory("s3-jit-teardown")
        await SpikeS3AcceptanceChecks.VerifyGracefulThenForcedTeardownWithClockAsync(temp.Path)
    }

    @OsFact(TestOs.Unix, "Unix PTY process-group teardown check requires Linux or macOS.")
    public async func Aot_GracefulThenForcedTeardown_WithInjectedClock_KillsAllDescendantsAndLeavesZeroZombies() Task {
        using let temp = TestTempDirectory("s3-aot-teardown")
        let result = await aotFixture.RunAotCommandAsync("--verify-teardown-clock", temp.Path)
        Assert.Contains("PASS:teardown-clock", result.StdoutUtf8, StringComparison.Ordinal)
    }

    @OsFact(TestOs.Unix, "Unix PTY surviving-descendant teardown check requires Linux or macOS.")
    public async func Jit_RootExitsOnSigterm_SurvivingDescendantIsStillForceKilledAfterGrace() Task {
        using let temp = TestTempDirectory("s3-jit-surviving")
        await SpikeS3AcceptanceChecks.VerifySurvivingDescendantKilledWhenRootExitsOnSigtermAsync(temp.Path)
    }

    @OsFact(TestOs.Unix, "Unix PTY surviving-descendant teardown check requires Linux or macOS.")
    public async func Aot_RootExitsOnSigterm_SurvivingDescendantIsStillForceKilledAfterGrace() Task {
        using let temp = TestTempDirectory("s3-aot-surviving")
        let result = await aotFixture.RunAotCommandAsync("--verify-surviving-descendant", temp.Path)
        Assert.Contains("PASS:surviving-descendant", result.StdoutUtf8, StringComparison.Ordinal)
    }

    @OsFact(TestOs.Unix, "Unix PTY SIGTERM-handler child spawn teardown check requires Linux or macOS.")
    public async func Jit_RootSigtermHandlerSpawnsSurvivingChild_TeardownKillsAndReportsForced() Task {
        using let temp = TestTempDirectory("s3-jit-sigterm-spawn")
        await SpikeS3AcceptanceChecks.VerifyRootSigtermHandlerSpawnsSurvivingChildAsync(temp.Path)
    }

    @OsFact(TestOs.Unix, "Unix PTY SIGTERM-handler child spawn teardown check requires Linux or macOS.")
    public async func Aot_RootSigtermHandlerSpawnsSurvivingChild_TeardownKillsAndReportsForced() Task {
        using let temp = TestTempDirectory("s3-aot-sigterm-spawn")
        let result = await aotFixture.RunAotCommandAsync("--verify-sigterm-spawn", temp.Path)
        Assert.Contains("PASS:sigterm-spawn", result.StdoutUtf8, StringComparison.Ordinal)
    }

    @OsFact(TestOs.Unix, "Unix PTY post-exit teardown check requires Linux or macOS.")
    public async func Jit_RootExitsBeforeTeardown_SurvivingDescendantIsKilledAndReaped() Task {
        using let temp = TestTempDirectory("s3-jit-post-exit")
        await SpikeS3AcceptanceChecks.VerifyTeardownAfterRootExitAsync(temp.Path)
    }

    @OsFact(TestOs.Unix, "Unix PTY post-exit teardown check requires Linux or macOS.")
    public async func Aot_RootExitsBeforeTeardown_SurvivingDescendantIsKilledAndReaped() Task {
        using let temp = TestTempDirectory("s3-aot-post-exit")
        let result = await aotFixture.RunAotCommandAsync("--verify-post-exit-teardown", temp.Path)
        Assert.Contains("PASS:post-exit-teardown", result.StdoutUtf8, StringComparison.Ordinal)
    }

    @OsFact(TestOs.Unix, "Unix PTY session ownership requires Linux or macOS.")
    public async func Jit_TeardownFindsGrandchildBornAfterRootExitAndReparentedBeforeTeardown() Task {
        using let temp = TestTempDirectory("s3-jit-grandchild")
        await SpikeS3AcceptanceChecks.VerifyReparentedGrandchildAsync(temp.Path, false)
    }

    @OsFact(TestOs.Unix, "Unix PTY session ownership requires Linux or macOS.")
    public async func Aot_TeardownFindsGrandchildBornAfterRootExitAndReparentedBeforeTeardown() Task {
        using let temp = TestTempDirectory("s3-aot-grandchild")
        let result = await aotFixture.RunAotCommandAsync("--verify-grandchild", temp.Path)
        Assert.Contains("PASS:grandchild", result.StdoutUtf8, StringComparison.Ordinal)
    }

    @OsFact(TestOs.Unix, "Unix PTY session ownership requires Linux or macOS.")
    public async func Jit_DisposeKillsAndReapsGrandchildBornAfterRootExit() Task {
        using let temp = TestTempDirectory("s3-jit-dispose-grandchild")
        await SpikeS3AcceptanceChecks.VerifyReparentedGrandchildAsync(temp.Path, true)
    }

    @OsFact(TestOs.Unix, "Unix PTY session ownership requires Linux or macOS.")
    public async func Aot_DisposeKillsAndReapsGrandchildBornAfterRootExit() Task {
        using let temp = TestTempDirectory("s3-aot-dispose-grandchild")
        let result = await aotFixture.RunAotCommandAsync("--verify-dispose-grandchild", temp.Path)
        Assert.Contains("PASS:dispose-grandchild", result.StdoutUtf8, StringComparison.Ordinal)
    }

    @OsFact(TestOs.Linux, "Linux orphan adoption requires PR_SET_CHILD_SUBREAPER.")
    public async func Jit_SupervisorReapsAdoptedChildrenBeforeAndAfterRootExit() Task {
        using let temp = TestTempDirectory("s3-jit-reap-adopted")
        await SpikeS3AcceptanceChecks.VerifyLinuxReapsAdoptedChildrenAsync(temp.Path)
    }

    @OsFact(TestOs.Linux, "Linux orphan adoption requires PR_SET_CHILD_SUBREAPER.")
    public async func Aot_SupervisorReapsAdoptedChildrenBeforeAndAfterRootExit() Task {
        using let temp = TestTempDirectory("s3-aot-reap-adopted")
        let result = await aotFixture.RunAotCommandAsync("--verify-reap-adopted-children", temp.Path)
        Assert.Contains("PASS:reap-adopted-children", result.StdoutUtf8, StringComparison.Ordinal)
    }

    @OsFact(TestOs.Linux, "Emergency root cleanup uses a Linux pidfd.")
    public async func Jit_SupervisorLossFaultsMonitorAndTerminatesRoot() Task {
        using let temp = TestTempDirectory("s3-jit-supervisor-loss")
        await SpikeS3AcceptanceChecks.VerifyLinuxSupervisorLossAsync(
            temp.Path, RepoPaths.ResolveDotnetPath(), []string{Path.Combine(AppContext.BaseDirectory, "Spike.S3.UnixPty.dll")}
        )
    }

    @OsFact(TestOs.Linux, "Emergency root cleanup uses a Linux pidfd.")
    public async func Aot_SupervisorLossFaultsMonitorAndTerminatesRoot() Task {
        using let temp = TestTempDirectory("s3-aot-supervisor-loss")
        let result = await aotFixture.RunAotCommandAsync("--verify-supervisor-loss", temp.Path)
        Assert.Contains("PASS:supervisor-loss", result.StdoutUtf8, StringComparison.Ordinal)
    }

    @OsFact(TestOs.Linux, "The Linux supervisor owns the root reservation.")
    public async func Jit_SupervisorLossAfterStatusRevokesReservation() Task {
        using let temp = TestTempDirectory("s3-jit-supervisor-loss-after-status")
        await SpikeS3AcceptanceChecks.VerifyLinuxSupervisorLossAfterStatusAsync(
            temp.Path, RepoPaths.ResolveDotnetPath(), []string{Path.Combine(AppContext.BaseDirectory, "Spike.S3.UnixPty.dll")}
        )
    }

    @OsFact(TestOs.Linux, "The Linux supervisor owns the root reservation.")
    public async func Aot_SupervisorLossAfterStatusRevokesReservation() Task {
        using let temp = TestTempDirectory("s3-aot-supervisor-loss-after-status")
        let result = await aotFixture.RunAotCommandAsync("--verify-supervisor-loss-after-status", temp.Path)
        Assert.Contains("PASS:supervisor-loss-after-status", result.StdoutUtf8, StringComparison.Ordinal)
    }

    @OsFact(TestOs.Linux, "Linux orphan adoption requires PR_SET_CHILD_SUBREAPER.")
    public async func Jit_PtyHostDoesNotAdoptUnrelatedOrphans() Task {
        using let temp = TestTempDirectory("s3-jit-orphan-isolation")
        await SpikeS3AcceptanceChecks.VerifyLinuxOrphanIsolationAsync(
            temp.Path, RepoPaths.ResolveDotnetPath(), []string{Path.Combine(AppContext.BaseDirectory, "Spike.S3.UnixPty.dll")}
        )
    }

    @OsFact(TestOs.Linux, "Linux orphan adoption requires PR_SET_CHILD_SUBREAPER.")
    public async func Aot_PtyHostDoesNotAdoptUnrelatedOrphans() Task {
        using let temp = TestTempDirectory("s3-aot-orphan-isolation")
        let result = await aotFixture.RunAotCommandAsync("--verify-orphan-isolation", temp.Path)
        Assert.Contains("PASS:orphan-isolation", result.StdoutUtf8, StringComparison.Ordinal)
    }

    @OsFact(TestOs.Unix, "Changing process groups requires Linux or macOS.")
    public async func Jit_TeardownAndDisposeKillStdioOnlyRootOutsideReservedGroup() Task {
        using let temp = TestTempDirectory("s3-jit-escaped-stdio-root")
        await SpikeS3AcceptanceChecks.VerifyStdioRootOutsideGroupAsync(
            temp.Path, RepoPaths.ResolveDotnetPath(), []string{Path.Combine(AppContext.BaseDirectory, "Spike.S3.UnixPty.dll")}
        )
    }

    @OsFact(TestOs.Unix, "Changing process groups requires Linux or macOS.")
    public async func Aot_TeardownAndDisposeKillStdioOnlyRootOutsideReservedGroup() Task {
        using let temp = TestTempDirectory("s3-aot-escaped-stdio-root")
        let result = await aotFixture.RunAotCommandAsync("--verify-escaped-stdio-root", temp.Path)
        Assert.Contains("PASS:escaped-stdio-root", result.StdoutUtf8, StringComparison.Ordinal)
    }

    @OsFact(TestOs.Unix, "Reserved-PID signaling requires Linux or macOS.")
    public async func Jit_EscapedStdioRootWithoutPidFd_ReceivesSigtermAndExitsGracefully() Task {
        using let temp = TestTempDirectory("s3-jit-cooperative-stdio-root")
        await SpikeS3AcceptanceChecks.VerifyCooperativeStdioRootOutsideGroupAsync(
            temp.Path, RepoPaths.ResolveDotnetPath(), []string{Path.Combine(AppContext.BaseDirectory, "Spike.S3.UnixPty.dll")}
        )
    }

    @OsFact(TestOs.Unix, "Reserved-PID signaling requires Linux or macOS.")
    public async func Aot_EscapedStdioRootWithoutPidFd_ReceivesSigtermAndExitsGracefully() Task {
        using let temp = TestTempDirectory("s3-aot-cooperative-stdio-root")
        let result = await aotFixture.RunAotCommandAsync("--verify-cooperative-stdio-root", temp.Path)
        Assert.Contains("PASS:cooperative-stdio-root", result.StdoutUtf8, StringComparison.Ordinal)
    }

    @Fact
    public func ProcessTreeScanner_DiscardsSubtreeWhenScanRootIdentityChangesDuringTraversal() {
        let tracked = []DescendantEntry{DescendantEntry(4242, 1, "99")}
        let table = []ProcessSnapshotEntry{
            ProcessSnapshotEntry(4242, 1, 42, 42, "99"),
            ProcessSnapshotEntry(5252, 4242, 42, 42, "100")
        }
        var checks = 0
        let discarded = ProcessTreeScanner.CaptureVerifiedDescendants(
            -1, -1, nil, tracked, () -> table,
            (_ DescendantEntry) -> {
                checks += 1
                return checks == 1
            }
        )
        Assert.Equal(2, checks)
        Assert.Empty(discarded)
        let kept = ProcessTreeScanner.CaptureVerifiedDescendants(
            -1, -1, nil, tracked, () -> table, (_ DescendantEntry) -> true
        )
        Assert.Equal(DescendantEntry(5252, 2, "100"), Assert.Single(kept))
    }

    @Fact
    public func ProcessTreeScanner_LinuxRejectsReusedIntermediateAndStaleParentEdge() {
        let table = []ProcessSnapshotEntry{
            ProcessSnapshotEntry(10, 1, 10, 10, "9"),
            ProcessSnapshotEntry(20, 10, 20, 20, "10"),
            ProcessSnapshotEntry(30, 20, 30, 30, "11"),
            ProcessSnapshotEntry(40, 10, 40, 40, "12"),
            ProcessSnapshotEntry(50, 40, 50, 50, "11"),
            ProcessSnapshotEntry(60, 40, 60, 60, "12")
        }
        var intermediateChecks = 0
        let captured = ProcessTreeScanner.CaptureVerifiedDescendants(
            10, -1, nil, Array.Empty[DescendantEntry](), () -> table,
            (entry DescendantEntry) -> {
                if entry.Pid == 20 {
                    intermediateChecks += 1
                    return intermediateChecks == 1
                }
                return true
            },
            -1, true
        )
        Assert.Equal(2, intermediateChecks)
        Assert.DoesNotContain(captured, e -> e.Pid == 30 || e.Pid == 50)
        Assert.Equal(DescendantEntry(60, 2, "12"), captured[0])
    }

    @Fact
    public func ProcessTreeScanner_UsesOneSnapshotForTrackedRootsAndOnlySeedsOwnedOrphans() {
        let tracked = []DescendantEntry{
            DescendantEntry(20, 2, "20"), DescendantEntry(30, 1, "30"), DescendantEntry(40, 1, "40")
        }
        var snapshots = 0
        let captured = ProcessTreeScanner.CaptureVerifiedDescendants(
            10, 10, 10, tracked,
            () -> {
                snapshots += 1
                return []ProcessSnapshotEntry{
                    ProcessSnapshotEntry(20, 70, 20, 10, "20"),
                    ProcessSnapshotEntry(21, 20, 20, 10, "21"),
                    ProcessSnapshotEntry(30, 1, 30, 30, "30"),
                    ProcessSnapshotEntry(31, 30, 30, 30, "31"),
                    ProcessSnapshotEntry(40, 1, 40, 40, "40"),
                    ProcessSnapshotEntry(50, 2, 50, 10, "50"),
                    ProcessSnapshotEntry(51, 2, 10, -1, "51"),
                    ProcessSnapshotEntry(52, 2, 10, 10, "9"),
                    ProcessSnapshotEntry(53, 2, 2, 2, "53"),
                    ProcessSnapshotEntry(55, 70, 55, 55, "55"),
                    ProcessSnapshotEntry(70, 2, 2, 2, "8")
                }
            },
            (_ DescendantEntry) -> true,
            70, true, "10"
        )
        Assert.Equal(1, snapshots)
        Assert.Equal(5, captured.Length)
        Assert.Equal(DescendantEntry(21, 3, "21"), captured[0])
        Assert.Equal(DescendantEntry(31, 2, "31"), captured[1])
        Assert.Contains(captured, e -> e.Pid == 50)
        Assert.Contains(captured, e -> e.Pid == 51)
        Assert.DoesNotContain(captured, e -> e.Pid == 52)
        Assert.Contains(captured, e -> e.Pid == 55)
    }

    @Fact
    public func ProcessTreeScanner_RetainsCorroboratedDarwinMembersThatLeaveScope() {
        SpikeS3AcceptanceChecks.VerifyDarwinMembershipHandoff()
    }

    @Fact
    public func ProcessTreeScanner_RetainsCorroboratedDarwinMembersAfterClockRollback() {
        SpikeS3AcceptanceChecks.VerifyDarwinMembershipAfterClockRollback()
    }

    @Fact
    public func ProcessTreeScanner_DarwinSidLookupFailureDoesNotRetireLiveIdentity() {
        SpikeS3AcceptanceChecks.VerifyDarwinSidLookupDoesNotRetireIdentity()
    }

    @Fact
    public func ProcessTreeScanner_DarwinSidHitRequiresStableBsdIdentity() {
        SpikeS3AcceptanceChecks.VerifyDarwinSidHitRequiresStableBsdIdentity()
    }

    @Fact
    public func ProcessTreeScanner_DarwinPidDecisionMatrix() {
        SpikeS3AcceptanceChecks.VerifyDarwinPidDecisionMatrix()
    }

    @Fact
    public func ProcessTreeScanner_DarwinSidRecheckPreservesOnlyLiveOwnership() {
        SpikeS3AcceptanceChecks.VerifyDarwinSidRecheckPreservesOnlyLiveOwnership()
    }

    @Fact
    public func ProcessTreeScanner_DarwinPendingChildBlocksAcrossRetries() {
        SpikeS3AcceptanceChecks.VerifyDarwinPendingChildBlocksUntilResolved()
    }

    @Fact
    public func ProcessTreeScanner_DarwinSessionPrefilterUsesShortStatus() {
        SpikeS3AcceptanceChecks.VerifyDarwinShortStatusPrefilter()
    }

    @Fact
    public func ProcessTreeScanner_RequiresDarwinParentQueryCorroboration() {
        SpikeS3AcceptanceChecks.VerifyDarwinParentQueryHandoff()
    }

    @Fact
    public func ProcessTreeScanner_DoesNotProbeReusedPidsAfterRetirement() {
        SpikeS3AcceptanceChecks.VerifyDarwinRetiredIdentitiesAreNotProbed()
    }

    @Fact
    public func ProcessTreeScanner_RetainsAndRetiresDarwinEvidenceAcrossRetries() {
        SpikeS3AcceptanceChecks.VerifyDarwinMembershipAcrossRetries()
    }

    @Fact
    public func ProcessTreeScanner_DarwinFreshReportSurvivesIdentityReplacement() {
        SpikeS3AcceptanceChecks.VerifyDarwinFreshReportSurvivesIdentityReplacement()
    }

    @Fact
    public func ProcessTreeScanner_DarwinPendingTokenRequiresFreshReport() {
        SpikeS3AcceptanceChecks.VerifyDarwinPendingTokenRequiresFreshReport()
    }

    @Fact
    public func ProcessTreeScanner_DarwinMetadataCorroboratesWithoutFreshListing() {
        SpikeS3AcceptanceChecks.VerifyDarwinMetadataCorroboratesWithoutFreshListing()
    }

    @Fact
    public func ProcessTreeScanner_DarwinRetirementDistinguishesDisappearanceFromReuse() {
        SpikeS3AcceptanceChecks.VerifyDarwinRetirementDistinguishesDisappearanceFromReuse()
    }

    @Fact
    public func ProcessTreeScanner_DarwinPendingZombieDoesNotBlock() {
        SpikeS3AcceptanceChecks.VerifyDarwinPendingZombieDoesNotBlock()
    }

    @Fact
    public func ProcessTreeScanner_DarwinFailedParentQueryDoesNotOwnChildren() {
        SpikeS3AcceptanceChecks.VerifyDarwinFailedParentQueryDoesNotOwnChildren()
    }

    @Fact
    public func ProcessTreeScanner_SameSecondSubsecondTokensAreDistinct() {
        let t1 = ProcessTreeScanner.FormatDarwinStartTimeToken(uint64(1765993840), uint64(42))
        let t2 = ProcessTreeScanner.FormatDarwinStartTimeToken(uint64(1765993840), uint64(43))
        Assert.Equal("1765993840.000042", t1)
        Assert.Equal("1765993840.000043", t2)
        Assert.NotEqual(t1, t2)

        if OperatingSystem.IsMacOS() {
            let selfPid = Environment.ProcessId
            let token = ProcessTreeScanner.TryReadProcessStartTimeToken(selfPid)
            Assert.False(string.IsNullOrWhiteSpace(token))
            let parts = token!!.Split('.')
            Assert.Equal(2, parts.Length)
            Assert.Equal(6, parts[1].Length)
            let mutatedUsec = if parts[1] == "999999" { "000000" } else { "999999" }
            Assert.False(ProcessTreeScanner.MatchesCapturedIdentity(DescendantEntry(selfPid, 1, parts[0] + "." + mutatedUsec)))
        }
    }

    @Fact
    public func ProcessSnapshotRetainsVerifiedEntriesButDoesNotConfirmPartialReads() {
        SpikeS3AcceptanceChecks.VerifySnapshotCompleteness()
    }

    @OsFact(TestOs.Unix, "The teardown reservation is Unix-only.")
    public async func Jit_UnconfirmedTeardownKeepsReservationAndActualStatus() Task {
        using let temp = TestTempDirectory("s3-jit-unconfirmed-teardown")
        await SpikeS3AcceptanceChecks.VerifyUnconfirmedTeardownKeepsReservationAsync(temp.Path)
    }

    @OsFact(TestOs.Unix, "The teardown reservation is Unix-only.")
    public async func Aot_UnconfirmedTeardownKeepsReservationAndActualStatus() Task {
        using let temp = TestTempDirectory("s3-aot-unconfirmed-teardown")
        let result = await aotFixture.RunAotCommandAsync("--verify-unconfirmed-teardown", temp.Path)
        Assert.Contains("PASS:unconfirmed-teardown", result.StdoutUtf8, StringComparison.Ordinal)
    }

    @OsFact(TestOs.Unix, "Unix process identity verification requires Linux or macOS.")
    public func ProcessTreeScanner_RejectsMismatchedStartTimeIdentity() {
        let selfPid = Environment.ProcessId
        let actualToken = ProcessTreeScanner.TryReadProcessStartTimeToken(selfPid)
        Assert.False(string.IsNullOrWhiteSpace(actualToken))

        let matching = DescendantEntry(selfPid, 1, actualToken!!)
        let stalePidReuse = DescendantEntry(selfPid, 1, "stale-start-time-token")
        Assert.True(ProcessTreeScanner.MatchesCapturedIdentity(matching))
        Assert.False(ProcessTreeScanner.MatchesCapturedIdentity(stalePidReuse))
    }

    @OsFact(TestOs.Unix, "Unix PTY SIGCHLD single-exit-report check requires Linux or macOS.")
    public async func Jit_ChildExitStatusReportedOnce_WithDotNetSigchldActive() Task {
        using let temp = TestTempDirectory("s3-jit-sigchld")
        await SpikeS3AcceptanceChecks.VerifySingleExitReportWithDotNetSigchldActiveAsync(temp.Path)
    }

    @OsFact(TestOs.Unix, "Unix PTY SIGCHLD single-exit-report check requires Linux or macOS.")
    public async func Aot_ChildExitStatusReportedOnce_WithDotNetSigchldActive() Task {
        using let temp = TestTempDirectory("s3-aot-sigchld")
        let result = await aotFixture.RunAotCommandAsync("--verify-sigchld-once", temp.Path)
        Assert.Contains("PASS:sigchld-once", result.StdoutUtf8, StringComparison.Ordinal)
    }

    @OsFact(TestOs.Unix, "Empirical posix_spawn(POSIX_SPAWN_SETSID) probe requires Linux or macOS.")
    public async func PosixSpawnSetsidProbe_ExecutesAndReportsControllingTerminalBehavior() Task {
        using let temp = TestTempDirectory("s3-probe")
        let jit = ChildProcessOptions(RepoPaths.ResolveDotnetPath())
        jit.Arguments.Add(Path.Combine(AppContext.BaseDirectory, "Spike.S3.UnixPty.dll"))
        await RunSpawnProbeAsync(jit, "JIT", temp.Path)
        await RunSpawnProbeAsync(ChildProcessOptions(aotFixture.ExecutablePath), "AOT", temp.Path)
    }

    private async func RunSpawnProbeAsync(options ChildProcessOptions, mode string, workingDir string) Task {
        // A blocked alternative spawner must not hang the test host.
        options.WorkingDirectory = workingDir
        options.Timeout = TimeSpan.FromSeconds(10)
        options.Arguments.Add("--probe-posix-spawn")
        let result = await ChildProcessRunner.RunAsync(options)
        let rid = RepoPaths.GetCurrentPortableRid()
        Assert.True(
            !result.TimedOut && result.ExitCode == 0,
            "Spawn probe failed ($mode, exit=${result.ExitCode}, timeout=${result.TimedOut}): ${result.StderrUtf8}"
        )
        Assert.Contains("POSIX_SPAWN_PROBE: rc=", result.StdoutUtf8, StringComparison.Ordinal)
        Console.Error.WriteLine("[Spike.S3][$rid] $mode ${result.StdoutUtf8.Trim()}")
    }

    private func FindAssemblyMetadata(assembly Assembly, key string) string? {
        for attr in assembly.GetCustomAttributes[AssemblyMetadataAttribute]() {
            if attr.Key == key {
                return attr.Value
            }
        }
        return nil
    }
}
