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
        try {
            Assert.False(work.IsCompleted)
            let replacement = slot.Replace("selection")
            Assert.Equal(original.Value, replacement.Value)
            Assert.NotSame(original, replacement)
        } finally {
            pending.SetResult(42)
        }
        Assert.False(await work.WaitAsync(TestLiveness.Watchdog))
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
        Assert.True(await work.WaitAsync(TestLiveness.Watchdog))
        Assert.Equal(19, committed)
    }

    @Fact
    public func InlineSettlementDuringNewerPublicationDiscardsOutsideTheFence() Task ->
        Task.Run(async () -> {
            let slot = IdentitySlot[int32](1)
            let pending = TaskCompletionSource[int32]()
            let stale = slot.TryAcquireAsync[int32](
                (_) -> pending.Task,
                (_) -> Assert.Fail("Published a stale acquisition."),
                (value) -> { let _ = slot.Replace(value) }
            )
            try {
                let current = slot.Replace(2)
                Assert.True(slot.TryCommit(current, () -> pending.SetResult(3)))
            } finally {
                let _ = pending.TrySetResult(3)
            }
            Assert.False(await stale)
            Assert.Equal(3, slot.Capture().Value)
        }).WaitAsync(TestLiveness.Watchdog)

    @Fact
    public func PublicationCannotReenterAcquisition() {
        let slot = IdentitySlot[int32](1)
        let acquire Func[int32, Task[int32]] = (_) -> {
            Assert.Fail("Acquired while the slot was publishing.")
            return Task.FromResult(0)
        }
        Assert.True(slot.TryCommit(slot.Capture(), () -> {
            let _ = Assert.Throws[InvalidOperationException](() -> {
                let _ = slot.TryAcquireAsync[int32](acquire, (_) -> Assert.Fail("Published reentrant work."))
            })
        }))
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
