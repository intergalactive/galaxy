package Galaxy.Base.Tests

import Galaxy.Base.Processes
import Microsoft.Win32.SafeHandles
import System
import System.Collections.Generic
import System.Diagnostics
import System.IO
import Xunit

public class ContainmentDecisionsTests {
    @Theory
    @InlineData("/proc/657")
    @InlineData(nil)
    public func ForeignOrUnverifiableProcfsCannotAuthorizeSignals(resolved string?) {
        Assert.Throws[PlatformNotSupportedException](() -> UnixTree.VerifyProcNamespace(656, resolved))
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
    @InlineData(true, false)
    @InlineData(false, true)
    public func WindowsChildHandleDuplicationClosesOnlyShortLivedCopies(failDuplicate bool, failCreate bool) {
        using let input = SafeFileHandle(11, false)
        using let output = SafeFileHandle(12, false)
        using let error = SafeFileHandle(13, false)
        let duplicates = List[SafeFileHandle]()
        let duplicate Func[SafeFileHandle, SafeFileHandle] = source -> {
            if failDuplicate && duplicates.Count == 1 {
                throw IOException("duplicate failed")
            }
            let copy = SafeFileHandle(source.DangerousGetHandle() + 100, false)
            duplicates.Add(copy)
            return copy
        }
        let create Func[SafeFileHandle, SafeFileHandle, SafeFileHandle, int32] = (childInput, childOutput, childError) -> {
            Assert.Same(duplicates[0], childInput)
            Assert.Same(duplicates[1], childOutput)
            Assert.Same(duplicates[2], childError)
            Assert.All(duplicates, copy -> Assert.False(copy.IsClosed))
            if failCreate {
                throw IOException("create failed")
            }
            return 23
        }
        if failDuplicate || failCreate {
            Assert.Throws[IOException](() -> {
                let _ = WindowsHandleInheritance.WithDuplicates(input, output, error, duplicate, create)
            })
        } else {
            Assert.Equal(23, WindowsHandleInheritance.WithDuplicates(input, output, error, duplicate, create))
        }
        Assert.Equal(if failDuplicate { 1 } else { 3 }, duplicates.Count)
        Assert.All(duplicates, copy -> Assert.True(copy.IsClosed))
        Assert.False(input.IsClosed)
        Assert.False(output.IsClosed)
        Assert.False(error.IsClosed)
    }

    @Fact
    public func UnixSupervisorUsesIndependentLaunchArgumentsAndEnvironment() {
        let source = ProcessStartInfo("fixture")
        source.ArgumentList.Add("assembly.dll")
        source.Environment["CONTAINMENT_TEST"] = "original"
        let first = UnixContainment.PrepareHost(source, "first")
        let second = UnixContainment.PrepareHost(source, "second")
        first.Environment["CONTAINMENT_TEST"] = "modified"
        Assert.Equal([]string{"assembly.dll"}, source.ArgumentList)
        Assert.Equal([]string{"assembly.dll", ProcessContainment.UnixSupervisorArgument, "second"}, second.ArgumentList)
        Assert.Equal("original", second.Environment["CONTAINMENT_TEST"])
        Assert.Equal("original", source.Environment["CONTAINMENT_TEST"])
    }
}
