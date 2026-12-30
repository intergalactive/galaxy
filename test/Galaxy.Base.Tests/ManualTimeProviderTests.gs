package Galaxy.Base.Tests

import Galaxy.Base.Time
import System
import System.Collections.Generic
import System.Threading
import System.Threading.Tasks
import Xunit

public class ManualTimeProviderTests {
    @Fact
    public func Advance_FiresDueTimersInChronologicalOrder() {
        let start = DateTimeOffset(2026, 6, 1, 12, 0, 0, TimeSpan.Zero)
        let clock = ManualTimeProvider(start)
        let fired = List[string]()

        using let t30 = clock.CreateTimer((_) -> fired.Add("30@${(clock.GetUtcNow() - start).TotalSeconds}"), nil, TimeSpan.FromSeconds(30), Timeout.InfiniteTimeSpan)
        using let t10 = clock.CreateTimer((_) -> fired.Add("10@${(clock.GetUtcNow() - start).TotalSeconds}"), nil, TimeSpan.FromSeconds(10), Timeout.InfiniteTimeSpan)
        using let t20 = clock.CreateTimer((_) -> fired.Add("20@${(clock.GetUtcNow() - start).TotalSeconds}"), nil, TimeSpan.FromSeconds(20), Timeout.InfiniteTimeSpan)

        clock.Advance(TimeSpan.FromSeconds(60))

        Assert.Equal([]string{"10@10", "20@20", "30@30"}, fired.ToArray())
        Assert.Equal(start + TimeSpan.FromSeconds(60), clock.GetUtcNow())
    }

    @Fact
    public async func TaskDelay_WithManualTimeProvider_CompletesImmediatelyWhenClockAdvances() Task {
        let clock = ManualTimeProvider()
        let delayTask = Task.Delay(TimeSpan.FromSeconds(60), clock)

        Assert.False(delayTask.IsCompleted)

        clock.Advance(TimeSpan.FromSeconds(59))
        Assert.False(delayTask.IsCompleted)

        clock.Advance(TimeSpan.FromSeconds(1))
        await delayTask
        Assert.True(delayTask.IsCompletedSuccessfully)
    }

    @Fact
    public func PeriodicTimer_FiresRepeatedlyAndStopsOnDispose() {
        let clock = ManualTimeProvider()
        var count = 0
        let timer = clock.CreateTimer((_) -> count += 1, nil, TimeSpan.FromSeconds(5), TimeSpan.FromSeconds(5))

        clock.Advance(TimeSpan.FromSeconds(17))
        Assert.Equal(3, count)

        timer.Dispose()
        clock.Advance(TimeSpan.FromSeconds(30))
        Assert.Equal(3, count)
    }

    @Fact
    public func Advance_ReentrantAdvanceInsideTimerCallback_DoesNotThrowOrRollBack() {
        let start = DateTimeOffset(2026, 6, 1, 12, 0, 0, TimeSpan.Zero)
        let clock = ManualTimeProvider(start)
        let events = List[string]()

        using let t20 = clock.CreateTimer(
            (_) -> events.Add("t20@${(clock.GetUtcNow() - start).TotalSeconds}"),
            nil,
            TimeSpan.FromSeconds(20),
            Timeout.InfiniteTimeSpan
        )
        using let t10 = clock.CreateTimer(
            (_) -> {
                events.Add("t10-start@${(clock.GetUtcNow() - start).TotalSeconds}")
                clock.Advance(TimeSpan.FromSeconds(30))
                events.Add("t10-end@${(clock.GetUtcNow() - start).TotalSeconds}")
            },
            nil,
            TimeSpan.FromSeconds(10),
            Timeout.InfiniteTimeSpan
        )

        // Outer target is +15s, while t10 re-entrantly advances the clock to +40s.
        clock.Advance(TimeSpan.FromSeconds(15))

        Assert.Equal([]string{"t10-start@10", "t20@20", "t10-end@40"}, events.ToArray())
        Assert.Equal(start + TimeSpan.FromSeconds(40), clock.GetUtcNow())
    }

    @Fact
    public func ZeroDueTimerCreatedInsideCallback_ExecutesAfterAlreadyDuePeersInRegistrationOrder() {
        let start = DateTimeOffset(2026, 6, 1, 12, 0, 0, TimeSpan.Zero)
        let clock = ManualTimeProvider(start)
        let order = List[string]()
        var timerC ITimer? = nil

        using let timerA = clock.CreateTimer(
            (_) -> {
                order.Add("A")
                timerC = clock.CreateTimer((_) -> order.Add("C"), nil, TimeSpan.Zero, Timeout.InfiniteTimeSpan)
            },
            nil,
            TimeSpan.FromSeconds(10),
            Timeout.InfiniteTimeSpan
        )
        using let timerB = clock.CreateTimer(
            (_) -> order.Add("B"),
            nil,
            TimeSpan.FromSeconds(10),
            Timeout.InfiniteTimeSpan
        )

        clock.Advance(TimeSpan.FromSeconds(10))
        timerC?.Dispose()

        Assert.Equal([]string{"A", "B", "C"}, order.ToArray())
    }

    @Fact
    public func ZeroDueTimerCreatedOutsideAdvance_FiresPromptly() {
        let clock = ManualTimeProvider()
        var fired = 0
        using let timer = clock.CreateTimer((_) -> fired += 1, nil, TimeSpan.Zero, Timeout.InfiniteTimeSpan)
        Assert.Equal(1, fired)
    }

    @Fact
    public async func Advance_ConcurrentAdvances_PreservesTotalElapsedTimeAndMonotonicListeners() Task {
        let start = DateTimeOffset(2026, 6, 1, 12, 0, 0, TimeSpan.Zero)
        let clock = ManualTimeProvider(start)
        let observedTicks = List[int64]()
        let listenerGate = Object()

        using let sub = clock.SubscribeAdvance((ticks int64) -> {
            lock listenerGate {
                observedTicks.Add(ticks)
            }
        })

        let workerCount = 8
        let stepsPerWorker = 50
        let step = TimeSpan.FromMilliseconds(10)
        let tasks = [workerCount]Task

        for w in 0 ... workerCount {
            tasks[w] = TestLiveness.RunDedicated(() -> {
                for _ in 0 ... stepsPerWorker {
                    clock.Advance(step)
                }
            })
        }

        await Task.WhenAll(tasks).WaitAsync(TestLiveness.Watchdog)

        let expectedTotal = TimeSpan.FromMilliseconds(float64(workerCount * stepsPerWorker * 10))
        Assert.Equal(start + expectedTotal, clock.GetUtcNow())

        lock listenerGate {
            Assert.Equal(workerCount * stepsPerWorker, observedTicks.Count)
            for i in 1 ... observedTicks.Count {
                Assert.True(
                    observedTicks[i] >= observedTicks[i - 1],
                    "Listener ticks decreased at index $i: ${observedTicks[i - 1]} -> ${observedTicks[i]}."
                )
            }
            Assert.Equal((start + expectedTotal).UtcTicks, observedTicks[observedTicks.Count - 1])
        }
    }

    @Fact
    public func ZeroDueTimerRegisteredAfterReentrantAdvancePastOuterTarget_FiresBeforeOuterAdvanceReturns() {
        let start = DateTimeOffset(2026, 6, 1, 12, 0, 0, TimeSpan.Zero)
        let clock = ManualTimeProvider(start)
        let events = List[string]()
        var zeroTimer ITimer? = nil

        using let t10 = clock.CreateTimer(
            (_) -> {
                events.Add("t10-before@${(clock.GetUtcNow() - start).TotalSeconds}")
                clock.Advance(TimeSpan.FromSeconds(30))
                zeroTimer = clock.CreateTimer(
                    (_) -> events.Add("zero@${(clock.GetUtcNow() - start).TotalSeconds}"),
                    nil,
                    TimeSpan.Zero,
                    Timeout.InfiniteTimeSpan
                )
                events.Add("t10-after@${(clock.GetUtcNow() - start).TotalSeconds}")
            },
            nil,
            TimeSpan.FromSeconds(10),
            Timeout.InfiniteTimeSpan
        )

        // Outer target is +15s, while t10 advances to +40s and then registers a TimeSpan.Zero timer.
        clock.Advance(TimeSpan.FromSeconds(15))
        zeroTimer?.Dispose()

        Assert.Equal([]string{"t10-before@10", "t10-after@40", "zero@40"}, events.ToArray())
        Assert.Equal(start + TimeSpan.FromSeconds(40), clock.GetUtcNow())
    }

    @Fact
    public async func CrossThreadZeroDueTimerCreatedDuringCallback_DoesNotDeadlockAndFires() Task {
        let start = DateTimeOffset(2026, 6, 1, 12, 0, 0, TimeSpan.Zero)
        let clock = ManualTimeProvider(start)
        var crossThreadFired = 0
        var zeroTimer ITimer? = nil

        using let t10 = clock.CreateTimer(
            (_) -> {
                let creator = Task.Factory.StartNew(
                    () -> {
                        zeroTimer = clock.CreateTimer(
                            (_) -> {
                                let _ = Interlocked.Increment(ref crossThreadFired)
                            },
                            nil,
                            TimeSpan.Zero,
                            Timeout.InfiniteTimeSpan
                        )
                    },
                    CancellationToken.None,
                    TaskCreationOptions.LongRunning,
                    TaskScheduler.Default
                )
                Assert.True(creator.Wait(TestLiveness.Watchdog), "Cross-thread CreateTimer(TimeSpan.Zero) deadlocked during active drain.")
            },
            nil,
            TimeSpan.FromSeconds(10),
            Timeout.InfiniteTimeSpan
        )

        await TestLiveness.RunDedicated(() -> clock.Advance(TimeSpan.FromSeconds(10))).WaitAsync(TestLiveness.Watchdog)
        zeroTimer?.Dispose()

        Assert.Equal(1, Volatile.Read(in crossThreadFired))
    }

    @Fact
    public func ReentrantAdvanceInsideListener_DeliversStrictlyNonDecreasingTicksIncludingFinalTick() {
        let start = DateTimeOffset(2026, 6, 1, 12, 0, 0, TimeSpan.Zero)
        let clock = ManualTimeProvider(start)
        let listener2Ticks = List[int64]()
        var listener1Advanced = false

        using let sub1 = clock.SubscribeAdvance((_) -> {
            if !listener1Advanced {
                listener1Advanced = true
                clock.Advance(TimeSpan.FromSeconds(5))
            }
        })
        using let sub2 = clock.SubscribeAdvance((ticks int64) -> listener2Ticks.Add(ticks))

        clock.Advance(TimeSpan.FromSeconds(10))

        Assert.Equal(start + TimeSpan.FromSeconds(15), clock.GetUtcNow())
        Assert.True(listener2Ticks.Count >= 2, "Expected listener 2 to observe both outer and nested advances.")
        for i in 1 ... listener2Ticks.Count {
            Assert.True(
                listener2Ticks[i] >= listener2Ticks[i - 1],
                "Listener 2 ticks decreased: ${listener2Ticks[i - 1]} -> ${listener2Ticks[i]}."
            )
        }
        Assert.Equal((start + TimeSpan.FromSeconds(15)).UtcTicks, listener2Ticks[listener2Ticks.Count - 1])
    }

    @Fact
    public async func CrossThreadZeroDueTimerCreatedDuringAdvanceListener_DoesNotDeadlockAndFiresBeforeAdvanceReturns() Task {
        let start = DateTimeOffset(2026, 6, 1, 12, 0, 0, TimeSpan.Zero)
        let clock = ManualTimeProvider(start)
        var fired = 0
        var zeroTimer ITimer? = nil
        var created = false

        using let sub = clock.SubscribeAdvance((_) -> {
            if !created {
                created = true
                let creator = Task.Factory.StartNew(
                    () -> {
                        zeroTimer = clock.CreateTimer(
                            (_) -> {
                                let _ = Interlocked.Increment(ref fired)
                            },
                            nil,
                            TimeSpan.Zero,
                            Timeout.InfiniteTimeSpan
                        )
                    },
                    CancellationToken.None,
                    TaskCreationOptions.LongRunning,
                    TaskScheduler.Default
                )
                Assert.True(creator.Wait(TestLiveness.Watchdog), "Cross-thread CreateTimer(TimeSpan.Zero) deadlocked during listener dispatch.")
            }
        })

        await TestLiveness.RunDedicated(() -> clock.Advance(TimeSpan.FromSeconds(10))).WaitAsync(TestLiveness.Watchdog)
        zeroTimer?.Dispose()

        Assert.Equal(1, Volatile.Read(in fired))
    }

    @Fact
    public func TimerCallbacks_FlowCapturedExecutionContextWithoutLeakingMutationsToCaller() {
        let clock = ManualTimeProvider()
        let flow = AsyncLocal[string]()
        let oneShotSeen = List[string]()
        let periodicSeen = List[string]()

        flow.Value = "registration-context"
        using let oneShot = clock.CreateTimer(
            (_) -> {
                oneShotSeen.Add(flow.Value ?? "<nil>")
                flow.Value = "mutated-in-oneshot"
            },
            nil,
            TimeSpan.FromSeconds(5),
            Timeout.InfiniteTimeSpan
        )
        using let periodic = clock.CreateTimer(
            (_) -> {
                periodicSeen.Add(flow.Value ?? "<nil>")
                flow.Value = "mutated-in-periodic"
            },
            nil,
            TimeSpan.FromSeconds(10),
            TimeSpan.FromSeconds(10)
        )

        flow.Value = "advance-caller-context"
        clock.Advance(TimeSpan.FromSeconds(25))

        Assert.Equal("advance-caller-context", flow.Value)
        Assert.Equal([]string{"registration-context"}, oneShotSeen.ToArray())
        Assert.Equal([]string{"registration-context", "registration-context"}, periodicSeen.ToArray())
    }

    @Fact
    public async func ConcurrentAdvanceAndCrossThreadZeroDueCreateOrChange_NeverDeadlocksOrStrandsTimers() Task {
        let clock = ManualTimeProvider()
        let iterations = 40
        var totalExpectedFires = 0
        var totalActualFires = 0
        let diagnostics = ChildClockDiagnostics()

        for iteration in 0 ... iterations {
            using let idleTimer = clock.CreateTimer(
                (_) -> {
                    let _ = Interlocked.Increment(ref totalActualFires)
                },
                nil,
                Timeout.InfiniteTimeSpan,
                Timeout.InfiniteTimeSpan
            )
            var createdZero ITimer? = nil
            var standaloneZero ITimer? = nil
            // Hold the active drain until the independently started registration returns.
            let driverEntered = TaskCompletionSource[bool]()
            let concurrentZero = TestLiveness.RunDedicated(() -> {
                diagnostics.Wait("iteration $iteration: advance entering driver callback", driverEntered.Task, TestLiveness.Watchdog)
                standaloneZero = clock.CreateTimer(
                    (_) -> {
                        let _ = Interlocked.Increment(ref totalActualFires)
                    },
                    nil,
                    TimeSpan.Zero,
                    Timeout.InfiniteTimeSpan
                )
            })

            using let driver = clock.CreateTimer(
                (_) -> {
                    driverEntered.SetResult(true)
                    let t1 = TestLiveness.RunDedicated(() -> {
                        createdZero = clock.CreateTimer(
                            (_) -> {
                                let _ = Interlocked.Increment(ref totalActualFires)
                            },
                            nil,
                            TimeSpan.Zero,
                            Timeout.InfiniteTimeSpan
                        )
                    })
                    let t2 = TestLiveness.RunDedicated(() -> {
                        let _ = idleTimer.Change(TimeSpan.Zero, Timeout.InfiniteTimeSpan)
                    })
                    diagnostics.Wait("iteration $iteration: cross-thread zero-due CreateTimer/Change inside driver callback",
                        Task.WhenAll(t1, t2, concurrentZero), TestLiveness.Watchdog)
                },
                nil,
                TimeSpan.FromMilliseconds(5),
                Timeout.InfiniteTimeSpan
            )
            totalExpectedFires += 3

            await diagnostics.WaitAsync("iteration $iteration: concurrent advance and standalone zero-due CreateTimer",
                Task.WhenAll(diagnostics.AdvanceAsync(clock, TimeSpan.FromMilliseconds(5), TestLiveness.Watchdog), concurrentZero),
                TestLiveness.Watchdog)
            standaloneZero?.Dispose()
            createdZero?.Dispose()
        }

        Assert.Equal(totalExpectedFires, Volatile.Read(in totalActualFires))
    }

    @Fact
    public async func HighContentionConcurrentAdvancesWithListeners_NeverDeadlocksOrLosesOwnership() Task {
        let start = DateTimeOffset(2026, 6, 1, 12, 0, 0, TimeSpan.Zero)
        let clock = ManualTimeProvider(start)
        let workerCount = 16
        let iterationsPerWorker = 60
        let step = TimeSpan.FromMilliseconds(1)
        let observedTicks = List[int64]()
        let listenerGate = Object()

        using let sub = clock.SubscribeAdvance((ticks int64) -> {
            lock listenerGate {
                observedTicks.Add(ticks)
            }
        })

        let workers = [workerCount]Task
        for w in 0 ... workerCount {
            let workerIndex = w
            workers[w] = TestLiveness.RunDedicated(() -> {
                for i in 0 ... iterationsPerWorker {
                    if (workerIndex + i) % 5 == 0 {
                        let snap = clock.GetUtcNow()
                        try {
                            clock.AdvanceTo(snap + step)
                        } catch (ArgumentOutOfRangeException) {
                            // Another worker already advanced past snap + step; advance relatively instead.
                            clock.Advance(step)
                        }
                    } else {
                        clock.Advance(step)
                    }
                }
            })
        }

        await Task.WhenAll(workers).WaitAsync(TestLiveness.Watchdog)

        // Every iteration advances the clock by at least 1 ms (relative or AdvanceTo),
        // and no waiter can ever stall or observe decreasing listener ticks.
        let elapsed = clock.GetUtcNow() - start
        Assert.True(elapsed >= TimeSpan.FromMilliseconds(float64(workerCount * iterationsPerWorker * 4 / 5)))

        lock listenerGate {
            Assert.True(observedTicks.Count > 0)
            for i in 1 ... observedTicks.Count {
                Assert.True(
                    observedTicks[i] >= observedTicks[i - 1],
                    "Listener ticks decreased at index $i: ${observedTicks[i - 1]} -> ${observedTicks[i]}."
                )
            }
            Assert.Equal(clock.GetUtcNow().UtcTicks, observedTicks[observedTicks.Count - 1])
        }
    }

    @Fact
    public func Advance_NegativeDelta_ThrowsArgumentOutOfRangeException() {
        let clock = ManualTimeProvider()
        let _ = Assert.Throws[ArgumentOutOfRangeException](() -> clock.Advance(TimeSpan.FromSeconds(-1)))
    }
}
