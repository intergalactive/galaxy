package Galaxy.Base.Tests.Concurrency

import Galaxy.Base.Concurrency
import Galaxy.Base.Time
import System
import System.Collections.Generic
import System.Threading
import System.Threading.Tasks
import Xunit

@AttributeUsage(AttributeTargets.Method, AllowMultiple = false)
public class GateStressFactAttribute : FactAttribute {
    public init() {
        if Environment.GetEnvironmentVariable("GALAXY_GATE_STRESS") != "1" {
            Skip = "Set GALAXY_GATE_STRESS=1 to run seeded gate stress tests locally."
        }
    }
}

public class GateStressTests {
    @GateStressFact
    public async func AdmissionAndRegistrationRaceRetirementAndDoubleRelease() Task {
        let seed = 4_001_003
        let random = Random(seed)
        try {
            await using let tasks = OwnedTaskScope(ManualTimeProvider())
            for round in 0 ... 16 {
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
        let sharedLease = acquire()!!
        let start = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let workers = List[Task[AdmissionLease?]]()
        let count = random.Next(4, 13)
        for i in 0 ... count {
            let beforeRelease = random.Next(4)
            let beforeAcquire = random.Next(4)
            let releaseAsynchronously = random.Next(2) == 0
            let worker = tasks.Spawn[AdmissionLease?](async (ct) -> {
                await start.Task.WaitAsync(ct).ConfigureAwait(false)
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
        start.SetResult()
        await Pause(random.Next(8))
        let drain = close()
        Assert.Null(acquire())
        let admitted = await Task.WhenAll(workers)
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

    @GateStressFact
    public async func CommitsRaceCloseAndDrainWithoutOverlapping() Task {
        let seed = 5_001_003
        let random = Random(seed)
        try {
            await using let tasks = OwnedTaskScope(ManualTimeProvider())
            for round in 0 ... 32 {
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
        for i in 0 ... count {
            let before = random.Next(4)
            let during = random.Next(1, 5)
            let worker = tasks.Spawn[bool](async (ct) -> {
                await start.Task.WaitAsync(ct).ConfigureAwait(false)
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
        start.SetResult()
        let all = Task.WhenAll(workers)
        let _ = await Task.WhenAny(entered.Task, all)
        await Pause(random.Next(1, 13))
        gate.Close()
        await gate.WaitForCommitsAsync(CancellationToken.None)
        Assert.Equal(0, Volatile.Read(in active))
        let atDrain = Volatile.Read(in finished)
        let results = await all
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

    @GateStressFact
    public async func NoAdmissionWinsAfterRefusingRetirementSucceeds() Task {
        let seed = 4_058_003
        let random = Random(seed)
        try {
            using let budget = CancellationTokenSource(TestLiveness.Watchdog)
            await using let tasks = OwnedTaskScope(ManualTimeProvider(), budget.Token)
            for round in 0 ... 128 {
                await RaceRefusingRetirement(tasks, random, budget.Token)
            }
        } catch (ex Exception) {
            Assert.Fail("Refusing retirement stress seed=$seed: $ex")
        }
    }

    private async func RaceRefusingRetirement(tasks OwnedTaskScope, random Random, budget CancellationToken) Task {
        let gate = AdmissionGate()
        using let held = gate.TryAdmit()!!
        let retirement = gate.RetireWhenIdleAsync(budget)
        let start = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let workers = List[Task]()
        for i in 0 ... random.Next(4, 13) {
            let beforeAdmit = random.Next(8)
            let beforeRelease = random.Next(8)
            let worker = tasks.Spawn(async (ct) -> {
                await start.Task.WaitAsync(ct).ConfigureAwait(false)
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
        start.SetResult()
        await Pause(random.Next(8))
        held.Dispose()
        await Task.WhenAll(workers).WaitAsync(budget)
    }

    private async func Pause(turns int32) Task {
        for i in 0 ... turns {
            await Task.Yield()
        }
    }
}
