package Galaxy.Base.Tests.Concurrency

import Galaxy.Base.Concurrency
import System
import System.Threading.Tasks
import Xunit

public class IdentitySlotTests {
    @Fact
    public async func ReplacingWithEqualDataWhileSuspendedDiscardsTheResultOutsideTheFence() Task {
        let slot = IdentitySlot[string]("selection")
        let original = slot.Capture()
        let pending = TaskCompletionSource[int32](TaskCreationOptions.RunContinuationsAsynchronously)
        var discarded = 0
        let work = slot.TryAcquireAsync[int32](
            (value) -> {
                Assert.Equal("selection", value)
                return pending.Task
            },
            (_) -> Assert.Fail("Published a stale acquisition."),
            (value) -> {
                discarded += value
                let _ = slot.Replace("after cleanup")
            }
        )
        Assert.False(work.IsCompleted)
        let replacement = slot.Replace("selection")
        Assert.Equal(original.Value, replacement.Value)
        Assert.NotSame(original, replacement)
        pending.SetResult(42)
        Assert.False(await work)
        Assert.Equal(42, discarded)
        Assert.Equal("after cleanup", slot.Capture().Value)
    }

    @Fact
    public async func UnchangedTokenCommitsTheAcquisitionExactlyOnce() Task {
        let slot = IdentitySlot[string]("selection")
        let pending = TaskCompletionSource[int32](TaskCreationOptions.RunContinuationsAsynchronously)
        var committed = 0
        let work = slot.TryAcquireAsync[int32](
            (_) -> pending.Task,
            (value) -> { committed += value },
            (_) -> Assert.Fail("Discarded a valid result.")
        )
        pending.SetResult(19)
        Assert.True(await work)
        Assert.Equal(19, committed)
    }

    @Fact
    public func ATokenFromAnotherSlotWithEqualContentsCannotCommit() {
        let slot = IdentitySlot[int32](7)
        let foreign = IdentitySlot[int32](7).Capture()
        Assert.False(slot.TryCommit(foreign, () -> Assert.Fail("Accepted a foreign token.")))
        let _ = Assert.Throws[InvalidOperationException](() -> {
            let _ = slot.TryCommit(slot.Capture(), () -> { let _ = slot.Replace(8) })
        })
        Assert.Equal(7, slot.Capture().Value)
    }
}
