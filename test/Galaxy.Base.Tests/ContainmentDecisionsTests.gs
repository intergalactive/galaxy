package Galaxy.Base.Tests

import Galaxy.Base.Processes
import Galaxy.Testing.Common
import Microsoft.Win32.SafeHandles
import System
import System.Collections.Generic
import System.ComponentModel
import System.Diagnostics
import System.IO
import System.IO.Pipes
import System.Text
import System.Threading
import System.Threading.Tasks
import Xunit

public class ContainmentDecisionsTests {
    @Theory
    @InlineData(2) // ENOENT
    @InlineData(3) // ESRCH
    public func ProcfsReadTreatsVanishedEntriesAsAbsent(errno int32) {
        Assert.Null(LinuxProcfs.ReadText("/proc/42/stat", _ -> throw IOException("Vanished", errno)))
    }

    @Fact
    public func ProcfsReadPreservesUnexpectedIoErrors() {
        let failure = IOException("I/O error", 5)
        let thrown = Assert.Throws[IOException](() -> { let _ = LinuxProcfs.ReadText("/proc/42/stat", _ -> throw failure) })
        Assert.Same(failure, thrown)
    }

    @OsFact(TestOs.Linux, "A procfs stat descriptor can still be opened after its process is reaped.")
    public async func ProcfsReadTreatsReapedChildAsAbsentAfterSuccessfulOpen() Task {
        let start = ProcessStartInfo("/bin/cat")
        start.UseShellExecute = false
        start.RedirectStandardInput = true
        using let child = Process.Start(start)!!
        using let input = child.StandardInput
        using let held = File.OpenHandle("/proc/${child.Id}/stat")
        input.Close()
        using let deadline = CancellationTokenSource(TimeSpan.FromSeconds(15))
        await child.WaitForExitAsync(deadline.Token)

        let path = "/proc/self/fd/${held.DangerousGetHandle()}"
        using let reopened = File.OpenHandle(path)
        Assert.Null(LinuxProcfs.ReadText(path))
    }

    @OsFact(TestOs.Linux, "The existing procfs descriptor directory only contains numeric entries.")
    public func ProcfsReadPreservesMissingChildrenErrorInExistingDirectory() {
        let failure = Assert.Throws[IOException](() -> { let _ = LinuxProcfs.ReadThreadChildren("/proc/self/fd") })
        Assert.Equal(2, failure.HResult) // ENOENT
    }

    @OsFact(TestOs.Linux, "Uses the native error from a non-directory procfs path component.")
    public func ProcfsReadAndScanDoNotTreatNotADirectoryAsDisappearance() {
        let read = Assert.Throws[IOException](() -> { let _ = LinuxProcfs.ReadText("/proc/self/stat/child") })
        let children = Assert.Throws[IOException](() -> { let _ = LinuxProcfs.ReadThreadChildren("/proc/self/stat") })
        let scan = Assert.Throws[IOException](() -> { let _ = LinuxProcfs.ReadTaskDirectories("/proc/self/stat") })
        Assert.Equal(20, read.HResult) // ENOTDIR
        Assert.Equal(20, children.HResult)
        Assert.Equal(20, scan.HResult)
        Assert.Null(LinuxProcfs.ReadText("/proc/-1/stat"))
        Assert.Null(LinuxProcfs.ReadThreadChildren("/proc/-1/task/-1"))
        Assert.Empty(LinuxProcfs.ReadTaskDirectories("/proc/-1/task"))
    }

    @Theory
    @InlineData(0, 0, 20, false)
    @InlineData(1, 1, 20, false)
    @InlineData(42, -1, 20, false)
    @InlineData(42, 20, 20, false)
    @InlineData(42, 41, 20, false)
    @InlineData(42, 42, 42, false)
    @InlineData(42, 42, -1, false)
    @InlineData(42, 42, 20, true)
    public func UnixGroupSignalRequiresAnIndependentChildLedGroup(pid int32, childGroup int32, callerGroup int32,
                                                                 expected bool) {
        Assert.Equal(expected, UnixTree.CanSignalChildGroup(pid, childGroup, callerGroup))
    }

    @Theory
    @InlineData(false, false, false, false)
    @InlineData(true, false, true, true)
    @InlineData(true, true, true, false)
    @InlineData(true, false, false, false)
    public func MacGroupWithNoSignalPermissionMustBeConfirmedExited(listed bool, live bool, observable bool, expected bool) {
        let members = MacPidListing(listed, []int32{42})
        Assert.Equal(expected, UnixTree.ConfirmMacGroupExited(42, members, _ ->
            MacIdentityRead(if observable { UnixIdentity(10, 0, 20, 42, 0, live) } else { nil }, false)))
    }

    @Fact
    public func WindowsSnapshotOmitsExitedRootAndStaleMembersButPreservesUncertainty() {
        let snapshot = WindowsJobMembers.Format(42, 10, []int32{10, 11, 12, 13}, pid -> switch pid {
            case 11: WindowsJobMemberState.Gone
            case 12: WindowsJobMemberState.Live
            case 13: WindowsJobMemberState.Unknown
            default: throw InvalidOperationException("The root exit comes from its retained handle.")
        }, () -> 4U)
        Assert.Equal("42 12 ?13 -", snapshot)

        let unreconciled = WindowsJobMembers.Format(42, 10, []int32{10}, _ -> throw InvalidOperationException(), () -> 1U)
        Assert.Equal("42 +", unreconciled)
    }

    @Fact
    public async func CancelledObservationLeavesTheExchangeForTheNextRequest() Task {
        using let watchdog = CancellationTokenSource(TimeSpan.FromSeconds(30))
        using let cancellation = CancellationTokenSource.CreateLinkedTokenSource(watchdog.Token)
        let name = "gx-pc-test-${Guid.NewGuid():N}"
        using let owner = NamedPipeServerStream(name, PipeDirection.InOut, 1, PipeTransmissionMode.Byte, PipeOptions.Asynchronous)
        using let responder = NamedPipeClientStream(".", name, PipeDirection.InOut, PipeOptions.Asynchronous)
        let connected = owner.WaitForConnectionAsync(watchdog.Token)
        await responder.ConnectAsync(watchdog.Token)
        await connected
        using let requests = StreamReader(responder)
        let replies = StreamWriter(responder)
        replies.AutoFlush = true
        let writer = StreamWriter(owner)
        writer.AutoFlush = true
        let supervisor = ContainmentSupervisor(() -> Task.FromResult(0), owner, Stream.Null, Stream.Null, Stream.Null,
                                               StreamReader(owner), writer, 10, OperatingSystem.IsWindows())
        try {
            let first = supervisor.SnapshotAsync(cancellation.Token)
            Assert.Equal("list", await requests.ReadLineAsync(watchdog.Token))
            cancellation.Cancel()
            let failure = await Assert.ThrowsAnyAsync[OperationCanceledException](() -> first)
            Assert.Equal(cancellation.Token, failure.CancellationToken)

            let retry = supervisor.SnapshotAsync(watchdog.Token)
            await replies.WriteLineAsync("- -".AsMemory(), watchdog.Token)
            Assert.Equal("list", await requests.ReadLineAsync(watchdog.Token))
            await replies.WriteLineAsync("42 11 -".AsMemory(), watchdog.Token)
            let observed = await retry
            Assert.Equal(42, observed.ExitCode)
            Assert.Equal(11, Assert.Single(observed.Members))
        } finally {
            await supervisor.ReleaseAsync()
        }
    }

    @Theory
    @InlineData(0, true)
    @InlineData(2, true)
    @InlineData(4, true)
    @InlineData(5, false)
    public async func WindowsJobDrainConfirmsAnEmptyJobThroughTheFinalPoll(nonEmptyReads int32, expected bool) Task {
        let timeout = TimeSpan.FromMilliseconds(25)
        var clock = TimeSpan.Zero
        var reads = 0
        var terminations = 0
        let drained = await WindowsJobDrain.ConfirmAsync(
            () -> { terminations++ },
            () -> {
                reads++
                return if reads <= nonEmptyReads { 1U } else { 0U }
            },
            () -> clock,
            interval -> {
                clock += interval
                return Task.CompletedTask
            }, timeout)
        Assert.Equal(expected, drained)
        Assert.Equal(if nonEmptyReads == 0 { 0 } else { 1 }, terminations)
        if !expected {
            Assert.Equal(timeout, clock)
        }
    }

    @Theory
    @InlineData(0, true)
    @InlineData(1, false)
    public async func WindowsJobDrainChecksWhetherTheJobEmptiedDuringAFailedTermination(remaining uint32, drained bool) Task {
        var reads = 0
        let failure = Win32Exception(5)
        let result = WindowsJobDrain.ConfirmAsync(
            () -> { throw failure },
            () -> {
                reads++
                return if reads == 1 { 1U } else { remaining }
            },
            () -> TimeSpan.Zero, _ -> throw InvalidOperationException(), TimeSpan.FromSeconds(5))
        if drained {
            Assert.True(await result)
        } else {
            Assert.Same(failure, await Assert.ThrowsAsync[Win32Exception](() -> result))
        }
    }

    @Theory
    @InlineData(0, false, "123 -")
    @InlineData(0, true, "123 -")
    @InlineData(1, true, "123 -")
    @InlineData(0, true, "+")
    @InlineData(0, true, "?123 -")
    public async func WindowsControlLossRequiresSupervisorCleanupConfirmation(supervisorCode int32, closeWriter bool,
                                                                                members string) Task {
        using let control = MemoryStream(Encoding.UTF8.GetBytes("42 $members\n"))
        let reader = StreamReader(control)
        let writer = StreamWriter(Stream.Null)
        var waits = 0
        let exited = TaskCompletionSource[int32](TaskCreationOptions.RunContinuationsAsynchronously)
        let supervisor = ContainmentSupervisor(() -> {
            waits++
            return exited.Task
        }, control,
            Stream.Null, Stream.Null, Stream.Null, reader, writer, 42, true)
        let first = await supervisor.SnapshotAsync()
        Assert.Equal(42, first.ExitCode)
        Assert.True(first.HasLiveMembers)
        if members != "123 -" {
            Assert.Empty(first.Members)
        }
        if closeWriter {
            writer.Dispose()
        }
        let final = supervisor.SnapshotAsync()
        Assert.False(final.IsCompleted)
        exited.SetResult(supervisorCode)
        if supervisorCode == 0 {
            let snapshot = await final
            Assert.Equal(42, snapshot.ExitCode)
            Assert.False(snapshot.HasLiveMembers)
            await supervisor.ReleaseAsync()
        } else {
            let failure = await Assert.ThrowsAsync[IOException](() -> final)
            Assert.Contains("exit code 1", failure.Message, StringComparison.Ordinal)
            Assert.Same(failure, await Assert.ThrowsAsync[IOException](() -> supervisor.ReleaseAsync()))
        }
        Assert.Equal(1, waits)
    }

    @Theory
    @InlineData("- -\n", "")
    @InlineData("42 -\n", "error:job query failed\n")
    public async func WindowsControlLossDoesNotHideMissingRootStatusOrProtocolErrors(first string, next string) Task {
        using let control = MemoryStream(Encoding.UTF8.GetBytes(first + next))
        let supervisor = ContainmentSupervisor(() -> Task.FromResult(0), control,
            Stream.Null, Stream.Null, Stream.Null, StreamReader(control), StreamWriter(Stream.Null), 42, true)
        let _ = await supervisor.SnapshotAsync()
        if next.Length == 0 {
            let _ = await Assert.ThrowsAsync[EndOfStreamException](() -> supervisor.SnapshotAsync())
        } else {
            let error = await Assert.ThrowsAsync[IOException](() -> supervisor.SnapshotAsync())
            Assert.Equal("job query failed", error.Message)
        }
        await supervisor.ReleaseAsync()
    }

    @Theory
    @InlineData(false, 1)
    @InlineData(true, 0)
    @InlineData(true, ContainmentSupervisor.PreLaunchFailure)
    public async func StartupCancellationIsPreservedIfTheDriverDidNotLaunchOrCleanupWasConfirmed(
        launchPossible bool, exitCode int32) Task {
        let cancellation = OperationCanceledException()
        let error = await Assert.ThrowsAsync[OperationCanceledException](
            () -> ContainmentSupervisor.RecoverStartAsync(cancellation, Task.FromResult(exitCode), launchPossible))
        Assert.Same(cancellation, error)
    }

    @Fact
    public async func StartupCancellationAfterStartReportsUnconfirmedCleanup() Task {
        let cancellation = OperationCanceledException()
        let error = await Assert.ThrowsAsync[ContainmentCleanupUnconfirmedException](
            () -> ContainmentSupervisor.RecoverStartAsync(cancellation, Task.FromResult(1), true))
        Assert.Same(cancellation, error.InnerExceptions[0])
        Assert.Contains("exit code 1", Assert.IsType[IOException](error.InnerExceptions[1]).Message, StringComparison.Ordinal)

        let timeout = TimeoutException("Supervisor did not exit.")
        let timedOut = await Assert.ThrowsAsync[ContainmentCleanupUnconfirmedException](
            () -> ContainmentSupervisor.RecoverStartAsync(cancellation, Task.FromException[int32](timeout), true))
        Assert.Same(cancellation, timedOut.InnerExceptions[0])
        Assert.Same(timeout, timedOut.InnerExceptions[1])
    }

    @Theory
    @InlineData("/proc/657", "NStgid:\t656\nNSpid:\t656\n")
    @InlineData(nil, "NStgid:\t656\nNSpid:\t656\n")
    @InlineData("/proc/656", "NStgid:\t656\t656\nNSpid:\t656\t656\n")
    @InlineData("/proc/656", "NStgid:\t656\nNSpid:\t656\t656\n")
    @InlineData("/proc/656", "NStgid:\t656\nNSpid:\t658\n")
    @InlineData("/proc/656", "NStgid:\t656\n")
    @InlineData("/proc/656", "NStgid:\t656\nNSpid:\t656\nNSpid:\t656\n")
    @InlineData("/proc/656", nil)
    public func ForeignOrUnverifiableProcfsCannotAuthorizeSignals(resolved string?, status string?) {
        Assert.Throws[PlatformNotSupportedException](() -> UnixTree.VerifyProcNamespace(656, resolved, status))
    }

    @Fact
    public func ProcfsAcceptsOneMatchingThreadAndGroupPid() {
        UnixTree.VerifyProcNamespace(656, "/proc/656", "Name:\tsupervisor\nNStgid:\t656\nNSpid:\t656\n")
    }

    @Fact
    public func LinuxDiscoverySkipsAQueuedChildRemovedByTheStaleSweep() {
        let tracked = Dictionary[int32, UnixMember]()
        let child = UnixIdentity(42, 0, 5, 10, 10, true)
        using let member = UnixMember(child, -1)
        tracked.Add(10, member)
        Assert.Same(child, UnixTree.ReadTrackedLinuxParent(10, tracked, _ -> child))

        // The queue retains the PID after the sweep, and procfs still has its zombie.
        Assert.True(tracked.Remove(10))
        let zombie = UnixIdentity(42, 0, 5, 10, 10, false)
        Assert.Null(UnixTree.ReadTrackedLinuxParent(10, tracked, _ -> zombie))
    }

    @Fact
    public func DeniedPidFdSignalsContinueAndOnlyFallBackForVerifiedDirectChildren() {
        let owned = Dictionary[int32, UnixMember]()
        for pid in []int32{10, 11, 12, 13} {
            owned.Add(pid, UnixMember(UnixIdentity(42, 0, 5, 10, 10, true), pid + 100))
        }
        let fdSignals = List[(int32, int32)]()
        let pidSignals = List[int32]()
        LinuxOwnedSignals.Send(owned, 5, 10,
            pid -> UnixIdentity(if pid == 12 { 43 } else { 42 }, 0, if pid == 11 { 10 } else { 5 }, 10, 10, true),
            (fd, flags) -> {
                fdSignals.Add((fd, flags))
                return fd == 113
            }, pid -> pidSignals.Add(pid))

        Assert.Contains((110, 4), fdSignals)
        for fd in []int32{110, 111, 112, 113} {
            Assert.Contains((fd, 0), fdSignals)
        }
        Assert.Equal([]int32{10}, pidSignals)
    }

    @Fact
    public func MacUnreadableSightingsBlockCleanupUntilConfirmedExitAndGroupCheck() {
        var empty = false
        var gone = false
        var listingFailed = false
        let tracker = MacTreeTracker(10, 5, (_, group) -> {
            if !group || listingFailed {
                return MacPidListing(!listingFailed, []int32{})
            }
            return MacPidListing(true, if empty { []int32{10} } else { []int32{10, 21} })
        }, pid -> MacIdentityRead(nil, pid == 10 || gone))

        tracker.Refresh()
        Assert.True(tracker.Unconfirmed)
        Assert.Contains(21, tracker.Suspects())
        let signaled = List[int32]()
        tracker.SignalMembers(pid -> signaled.Add(pid))
        Assert.Empty(signaled)

        empty = true
        tracker.Refresh()
        Assert.True(tracker.Unconfirmed)
        Assert.Contains(21, tracker.Suspects())

        gone = true
        listingFailed = true
        tracker.Refresh()
        Assert.True(tracker.Unconfirmed)
        Assert.Empty(tracker.Suspects())
        listingFailed = false
        tracker.Refresh()
        Assert.False(tracker.Unconfirmed)
    }

    @Fact
    public func MacKeepsFreshPendingIdentityWhenOldTokenIsRetiredInTheSameScan() {
        var listed = true
        var gone = false
        var identity = UnixIdentity(13, 1, 1, 21, 21, true)
        let tracker = MacTreeTracker(10, 5,
            (_, group) -> MacPidListing(true, if group && listed { []int32{21} } else { []int32{} }),
            _ -> MacIdentityRead(if gone { nil } else { identity }, gone))

        tracker.Refresh(true)
        Assert.Contains(21, tracker.Suspects())

        // The second listing sees the new incarnation before the pending sweep retires the old one.
        identity = UnixIdentity(13, 2, 1, 21, 21, true)
        tracker.Refresh(true)
        listed = false
        tracker.Refresh(true)
        Assert.True(tracker.Unconfirmed)
        Assert.Contains(21, tracker.Suspects())
        tracker.SignalMembers(_ -> { throw InvalidOperationException("An unresolved incarnation must not be signaled.") })

        gone = true
        tracker.Refresh(true)
        Assert.False(tracker.Unconfirmed)
        Assert.Empty(tracker.Suspects())
    }

    @Fact
    public func MacRetainsKnownButUnreadableDetachedIdentityAndNeverSignalsItsReplacement() {
        var groupHasChild = true
        var identity UnixIdentity? = UnixIdentity(13, 0, 10, 10, 0, true)
        let tracker = MacTreeTracker(10, 5,
            (_, group) -> MacPidListing(true, if group && groupHasChild { []int32{21} } else { []int32{} }),
            _ -> MacIdentityRead(identity, false))

        tracker.Refresh()
        Assert.Contains(21, tracker.Live)
        groupHasChild = false
        identity = nil
        tracker.Refresh()
        Assert.True(tracker.Unconfirmed)
        Assert.Contains(21, tracker.Suspects())

        let signaled = List[int32]()
        identity = UnixIdentity(13, 0, 1, 21, 0, true)
        tracker.Refresh()
        tracker.SignalMembers(pid -> signaled.Add(pid))
        Assert.Equal([]int32{21}, signaled)
        signaled.Clear()

        identity = UnixIdentity(14, 0, 1, 21, 0, true)
        tracker.Refresh()
        tracker.SignalMembers(pid -> signaled.Add(pid))
        Assert.Empty(signaled)
        Assert.False(tracker.Unconfirmed)
    }

    @Theory
    @InlineData(false, false)
    @InlineData(false, true)
    @InlineData(true, false)
    public func MacRetainsAndDoesNotSignalChildrenFromAnUncorroboratedListing(unreadable bool, reuse bool) {
        var rootAlive = true
        var childGone = false
        let root = UnixIdentity(10, 0, 5, 10, 10, true)
        var child UnixIdentity? = if unreadable { nil } else { UnixIdentity(21, 0, 10, 21, 21, true) }
        let tracker = MacTreeTracker(10, 5, (_, group) -> {
            if group {
                return MacPidListing(true, if rootAlive { []int32{10} } else { []int32{} })
            }
            rootAlive = false
            return MacPidListing(true, []int32{21})
        }, pid -> if pid == 10 { MacIdentityRead(if rootAlive { root } else { nil }, !rootAlive) }
                  else { MacIdentityRead(child, childGone) })

        tracker.Refresh()
        Assert.Contains(21, tracker.Suspects())
        tracker.Refresh(true)
        Assert.True(tracker.Unconfirmed)
        Assert.Contains(21, tracker.Suspects())
        Assert.Empty(tracker.Live)
        tracker.SignalMembers(_ -> { throw InvalidOperationException("Uncorroborated child must not be signaled.") })

        childGone = !reuse
        child = if reuse { UnixIdentity(22, 0, 1, 21, 21, true) } else { nil }
        tracker.Refresh(true)
        Assert.False(tracker.Unconfirmed)
        Assert.Empty(tracker.Suspects())
    }

    @Theory
    @InlineData(false, false)
    @InlineData(true, false)
    @InlineData(false, true)
    public func WindowsSupervisorClosesDriverPipeHandlesAfterCreateOrFailure(failOpen bool, failCreate bool) {
        let handles = List[SafeFileHandle]()
        let opened = List[(string, bool)]()
        let connect Func[string, bool, SafeFileHandle] = (name, read) -> {
            if failOpen && handles.Count == 1 {
                throw IOException("open failed")
            }
            opened.Add((name, read))
            let handle = SafeFileHandle(nint(11 + handles.Count), false)
            handles.Add(handle)
            return handle
        }
        let create Func[WindowsDriverPipes, int32] = pipes -> {
            Assert.Same(handles[0], pipes.Input)
            Assert.Same(handles[1], pipes.Output)
            Assert.Same(handles[2], pipes.Error)
            Assert.Equal([](string, bool){("driver-i", true), ("driver-o", false), ("driver-e", false)}, opened)
            Assert.All(handles, handle -> Assert.False(handle.IsClosed))
            if failCreate {
                throw IOException("create failed")
            }
            return 23
        }
        if failOpen || failCreate {
            Assert.Throws[IOException](() -> {
                let _ = WindowsDriverPipes.WithHandles("driver", connect, create)
            })
        } else {
            Assert.Equal(23, WindowsDriverPipes.WithHandles("driver", connect, create))
        }
        Assert.Equal(if failOpen { 1 } else { 3 }, handles.Count)
        Assert.All(handles, handle -> Assert.True(handle.IsClosed))
    }

    @Fact
    public func SupervisorLaunchUsesAnOwnedSnapshotAcrossPreparations() {
        let args = List[string]{"assembly.dll"}
        let env = Dictionary[string, string?]()
        env["CONTAINMENT_TEST"] = "original"
        let source = ContainmentLaunch(Path.GetFullPath("fixture"), args, environment: env)
        args.Clear()
        env["CONTAINMENT_TEST"] = "modified"
        let first = ContainmentSupervisor.PrepareHost(source, "first")
        let second = ContainmentSupervisor.PrepareHost(source, "second")
        Assert.Equal([]string{"assembly.dll"}, source.Arguments)
        Assert.Equal([]string{"assembly.dll", ProcessContainment.SupervisorArgument, "first"}, first.Arguments)
        Assert.Equal([]string{"assembly.dll", ProcessContainment.SupervisorArgument, "second"}, second.Arguments)
        Assert.Equal("original", second.EnvironmentForSpawn()["CONTAINMENT_TEST"])
        Assert.Equal("original", source.EnvironmentForSpawn()["CONTAINMENT_TEST"])
    }
}
