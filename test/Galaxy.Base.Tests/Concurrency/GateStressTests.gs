package Galaxy.Base.Tests.Concurrency

import Galaxy.Base.Concurrency
import Galaxy.Base.Time
import System
import System.Collections.Generic
import System.Threading
import System.Threading.Tasks
import Xunit

public class GateStressTests {
    private let stressEnabled bool = Environment.GetEnvironmentVariable("GALAXY_GATE_STRESS") == "1"

    @Fact
    public async func AdmissionAndRegistrationRaceRetirementAndDoubleRelease() Task {
        let seed = 4_001_003
        let random = Random(seed)
        let rounds = if stressEnabled { 256 } else { 16 }
        try {
            await using let tasks = OwnedTaskScope(ManualTimeProvider())
            for round in 0 ... rounds {
                let admissions = AdmissionGate()
                await RaceCountedGate(tasks, random, () -> admissions.TryAdmit(),
                    () -> admissions.RetireAsync(CancellationToken.None))
                let registrations = RegistrationGate()
                await RaceCountedGate(tasks, random, () -> registrations.TryBeginRegistration(),
                    () -> registrations.CloseAndWaitAsync(CancellationToken.None))
            }
        } catch (ex Exception) {
            Assert.Fail("Counted gate stress seed=$seed: $ex")
        }
    }

    private async func RaceCountedGate(
        tasks OwnedTaskScope,
        random Random,
        acquire Func[AdmissionLease?],
        close Func[Task]
    ) Task {
        let held = List[AdmissionLease]{acquire()!!}
        using let sharedLease = acquire()!!
        let start = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let workers = List[Task[AdmissionLease?]]()
        let count = random.Next(4, 13)
        try {
            for i in 0 ... count {
                let beforeRelease = random.Next(4)
                let beforeAcquire = random.Next(4)
                let releaseAsynchronously = random.Next(2) == 0
                let worker = tasks.Spawn[AdmissionLease?](async (_) -> {
                    await start.Task.ConfigureAwait(false)
                    await Pause(beforeRelease)
                    if releaseAsynchronously {
                        await sharedLease.DisposeAsync().ConfigureAwait(false)
                    } else {
                        sharedLease.Dispose()
                    }
                    await Pause(beforeAcquire)
                    return acquire()
                })
                workers.Add(worker.Completion)
            }
        } finally {
            start.SetResult()
        }
        await Pause(random.Next(8))
        let drain = close()
        Assert.Null(acquire())
        let admitted = await Task.WhenAll(workers).WaitAsync(TestLiveness.Watchdog)
        for lease in admitted {
            if let live = lease {
                held.Add(live)
            }
        }
        let releaseOrder = held.ToArray()
        Random(random.Next()).Shuffle[AdmissionLease](releaseOrder)
        for lease in releaseOrder {
            Assert.False(drain.IsCompleted)
            lease.Dispose()
        }
        Assert.True(drain.IsCompletedSuccessfully, "Missed the final release.")
        await drain
        Assert.Null(acquire())
    }

    @Fact
    public async func CommitsRaceCloseAndDrainWithoutOverlapping() Task {
        let seed = 5_001_003
        let random = Random(seed)
        let rounds = if stressEnabled { 512 } else { 32 }
        try {
            await using let tasks = OwnedTaskScope(ManualTimeProvider())
            for round in 0 ... rounds {
                await RaceCommits(tasks, random)
            }
        } catch (ex Exception) {
            Assert.Fail("Commit gate stress seed=$seed: $ex")
        }
    }

    private async func RaceCommits(tasks OwnedTaskScope, random Random) Task {
        let gate = CommitGate()
        let start = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let entered = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let workers = List[Task[bool]]()
        var active = 0
        var finished = 0
        let count = random.Next(4, 13)
        try {
            for i in 0 ... count {
                let before = random.Next(4)
                let during = random.Next(1, 5)
                let worker = tasks.Spawn[bool](async (ct) -> {
                    await start.Task.ConfigureAwait(false)
                    await Pause(before)
                    return await gate.TryCommitAsync(async (_) -> {
                        Assert.Equal(1, Interlocked.Increment(ref active))
                        let _ = entered.TrySetResult()
                        await Pause(during)
                        let _ = Interlocked.Increment(ref finished)
                        Assert.Equal(0, Interlocked.Decrement(ref active))
                    }, ct).ConfigureAwait(false)
                })
                workers.Add(worker.Completion)
            }
        } finally {
            start.SetResult()
        }
        let all = Task.WhenAll(workers)
        let _ = await Task.WhenAny(entered.Task, all).WaitAsync(TestLiveness.Watchdog)
        await Pause(random.Next(1, 13))
        gate.Close()
        await gate.WaitForCommitsAsync(CancellationToken.None).WaitAsync(TestLiveness.Watchdog)
        Assert.Equal(0, Volatile.Read(in active))
        let atDrain = Volatile.Read(in finished)
        let results = await all.WaitAsync(TestLiveness.Watchdog)
        var accepted = 0
        for result in results {
            if result {
                accepted += 1
            }
        }
        Assert.True(accepted > 0, "An open gate never committed.")
        Assert.Equal(accepted, atDrain)
        Assert.Equal(atDrain, finished)
        Assert.False(await gate.TryCommitAsync((_) -> Task.CompletedTask, CancellationToken.None))
    }

    @Fact
    public async func NoAdmissionWinsAfterRefusingRetirementSucceeds() Task {
        let seed = 4_058_003
        let random = Random(seed)
        let rounds = if stressEnabled { 512 } else { 16 }
        try {
            using let budget = CancellationTokenSource(TestLiveness.Watchdog)
            await using let tasks = OwnedTaskScope(ManualTimeProvider(), budget.Token)
            for round in 0 ... rounds {
                await RaceRefusingRetirement(tasks, random, budget.Token)
            }
        } catch (ex Exception) {
            Assert.Fail("Refusing retirement stress seed=$seed: $ex")
        }
    }

    private async func RaceRefusingRetirement(tasks OwnedTaskScope, random Random, budget CancellationToken) Task {
        let gate = AdmissionGate()
        using let held = gate.TryAdmit()!!
        // The helper makes its first attempt synchronously, while held is live.
        let retirement = gate.RetireWhenIdleAsync(budget)
        Assert.False(retirement.IsCompleted, "The busy attempt must wait for a release.")
        let probe = gate.TryAdmit()
        Assert.True(probe != nil, "A busy retirement attempt must leave admissions open.")
        probe!!.Dispose()
        let start = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let workers = List[Task]()
        try {
            for i in 0 ... random.Next(4, 13) {
                let beforeAdmit = random.Next(8)
                let beforeRelease = random.Next(8)
                let worker = tasks.Spawn(async (ct) -> {
                    await start.Task.ConfigureAwait(false)
                    await Pause(beforeAdmit)
                    if let lease = gate.TryAdmit() {
                        using let admitted = lease
                        await Pause(beforeRelease)
                        Assert.False(retirement.IsCompletedSuccessfully, "Retirement succeeded with an outstanding lease.")
                    }
                    await retirement.WaitAsync(ct).ConfigureAwait(false)
                    using let late = gate.TryAdmit()
                    Assert.Null(late)
                })
                workers.Add(worker.Completion)
            }
        } finally {
            start.SetResult()
        }
        await Pause(random.Next(8))
        held.Dispose()
        await retirement.WaitAsync(budget)
        using let afterRetirement = gate.TryAdmit()
        Assert.Null(afterRetirement)
        await Task.WhenAll(workers).WaitAsync(budget)
    }

    @Fact
    public async func IdleRetirementAndAdmissionCannotBothSucceed() Task {
        let seed = 4_058_004
        let random = Random(seed)
        let rounds = if stressEnabled { 512 } else { 16 }
        try {
            using let budget = CancellationTokenSource(TestLiveness.Watchdog)
            await using let tasks = OwnedTaskScope(ManualTimeProvider(), budget.Token)
            for round in 0 ... rounds {
                await RaceIdleRetirementAgainstAdmission(tasks, random, budget.Token)
            }
        } catch (ex Exception) {
            Assert.Fail("Idle retirement versus admission stress seed=$seed: $ex")
        }
    }

    private async func RaceIdleRetirementAgainstAdmission(
        tasks OwnedTaskScope, random Random, budget CancellationToken
    ) Task {
        let gate = AdmissionGate()
        let start = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        var remaining = 2
        let meet Func[CancellationToken, Task] = (ct) -> {
            if Interlocked.Decrement(ref remaining) == 0 {
                let _ = start.TrySetResult()
            }
            return start.Task.WaitAsync(ct)
        }
        let beforeAdmission = random.Next(3)
        let beforeRetirement = random.Next(3)
        let admission = tasks.Spawn[AdmissionLease?](async (ct) -> {
            await meet(ct).ConfigureAwait(false)
            await Pause(beforeAdmission)
            return gate.TryAdmit()
        })
        try {
            let retirement = tasks.Spawn[bool](async (ct) -> {
                await meet(ct).ConfigureAwait(false)
                await Pause(beforeRetirement)
                return gate.TryRetireIfIdle()
            })
            using let acquired = await admission.Completion.WaitAsync(budget)
            let retired = await retirement.Completion.WaitAsync(budget)
            Assert.True(retired != (acquired != nil), "Exactly one of retirement and admission must succeed.")
            using let subsequent = gate.TryAdmit()
            if retired {
                Assert.Null(subsequent)
            } else {
                Assert.NotNull(subsequent)
            }
        } finally {
            let _ = start.TrySetResult()
        }
    }

    private async func Pause(turns int32) Task {
        for i in 0 ... turns {
            await Task.Yield()
        }
    }
}
