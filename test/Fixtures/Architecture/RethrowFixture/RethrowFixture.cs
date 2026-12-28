using System;
using System.Collections.Generic;
using System.Threading;
using System.Threading.Tasks;

public static class RethrowFixture
{
#if INSERT_UNRELATED
    public static int Unrelated() => 23;
#endif

    public static void CallGeneratedLocal()
    {
        static void Drop() => Task.Delay(1);
        Drop();
    }

    private sealed class Gate<T>
    {
        internal static readonly object Sync = new();
    }

    public static async Task DifferentInstantiationDoesNotReleaseAsync()
    {
        Monitor.Enter(Gate<int>.Sync);
        Monitor.Exit(Gate<string>.Sync);
        await Task.Yield();
    }

    public static async Task MatchingInstantiationReleasesAsync()
    {
        Monitor.Enter(Gate<int>.Sync);
        Monitor.Exit(Gate<int>.Sync);
        await Task.Yield();
    }

    private static readonly Lock ScopeLock = new();

    public static async Task ResetLockScopeDoesNotReleaseAsync()
    {
        {
            Lock.Scope acquired = ScopeLock.EnterScope();
            acquired = default;
            try { acquired.Dispose(); }
            catch (SynchronizationLockException) { }
        }
        await Task.Yield();
    }

    public static async Task OverwrittenLockScopeDoesNotReleaseAsync(bool replace)
    {
        {
            Lock.Scope acquired = ScopeLock.EnterScope(), other = default;
            ref Lock.Scope alias = ref (replace ? ref acquired : ref other);
            alias = other;
            try { acquired.Dispose(); }
            catch (SynchronizationLockException) { }
        }
        await Task.Yield();
    }

    private static void ResetScope(ref Lock.Scope acquired) => acquired = default;

    public static async Task EscapedLockScopeDoesNotReleaseAsync()
    {
        {
            Lock.Scope acquired = ScopeLock.EnterScope();
            ResetScope(ref acquired);
            try { acquired.Dispose(); }
            catch (SynchronizationLockException) { }
        }
        await Task.Yield();
    }

    public static async Task UnmodifiedLockScopeReleasesAsync()
    {
        {
            Lock.Scope acquired = ScopeLock.EnterScope();
            acquired.Dispose();
        }
        await Task.Yield();
    }

    public static Task OverwritesTaskWithOutArgument(Dictionary<string, Task> map)
    {
        Task pending = Task.Run(static () => { });
        _ = map.TryGetValue("key", out pending);
        return pending;
    }

    public static Task OverwritesArgumentSlotWithOutArgument(Dictionary<string, Task> map, Task pending)
    {
        pending = Task.Run(static () => { });
        _ = map.TryGetValue("key", out pending);
        return pending;
    }

    public static Task ReturnsTaskAliasedBeforeOutWrite(Dictionary<string, Task> map)
    {
        Task pending = Task.Run(static () => { });
        Task original = pending;
        _ = map.TryGetValue("key", out pending);
        return original;
    }

    private static void OverwriteThenThrow(out Task value)
    {
        value = Task.CompletedTask;
        throw new InvalidOperationException();
    }

    public static Task OverwritesTaskBeforeThrowing()
    {
        Task pending = Task.Run(static () => { });
        try { OverwriteThenThrow(out pending); }
        catch (InvalidOperationException) { }
        return pending;
    }

    private struct StructHolder
    {
        public Task Work;
    }

    public sealed class HeapHolder
    {
        public Task Work;
    }

    public static bool DropsTaskStoredInLocalStruct()
    {
        StructHolder holder = default;
        holder.Work = Task.Run(static () => { });
        return holder.Work.IsCompleted;
    }

    public static bool DropsTaskStoredInArgumentStruct(ValueTuple<Task> holder)
    {
        holder.Item1 = Task.Run(static () => { });
        return holder.Item1.IsCompleted;
    }

    public static void StoresTaskInHeapField(HeapHolder holder) => holder.Work = Task.Run(static () => { });

    public static void StoresTaskInGenericHeapField(System.Runtime.CompilerServices.StrongBox<Task> holder)
        => holder.Value = Task.Run(static () => { });

    public static void DropsStartedTask() => new Task(static () => { }).Start();

    public static void DropsSchedulerStartedTask() => new Task(static () => { }).Start(TaskScheduler.Default);

    public static Task ReturnsStartedTask()
    {
        Task work = new(static () => { });
        work.Start();
        return work;
    }

    public static void PollingThroughTokenGetter(CancellationTokenSource source)
    {
        while (!source.Token.IsCancellationRequested) { }
    }

    public static void PollingWithOnlyTokenGetters(CancellationToken token)
    {
        while (!token.IsCancellationRequested && token.CanBeCanceled) { }
    }

    public static void PollingThroughTokenGetterWithWork(CancellationTokenSource source, Action work)
    {
        while (!source.Token.IsCancellationRequested)
            work();
    }

    public static void PollsWhileGettingTaskAwaiter(CancellationToken token, Task pending)
    {
        while (!token.IsCancellationRequested)
            _ = pending.GetAwaiter();
    }

    public static void PollsWhileConfiguringValueTask(CancellationToken token, ValueTask pending)
    {
        while (!token.IsCancellationRequested)
            _ = pending.ConfigureAwait(false);
    }

    public static void PollsWhileGettingConfiguredAwaiter(CancellationToken token, ValueTask pending)
    {
        while (!token.IsCancellationRequested)
            _ = pending.ConfigureAwait(false).GetAwaiter();
    }

    public static void PollsWhileThrowingOnCancellation(CancellationToken token)
    {
        while (!token.IsCancellationRequested)
            token.ThrowIfCancellationRequested();
    }

    public static void PollsByThrowingOnCancellation(CancellationToken token)
    {
        while (true)
            token.ThrowIfCancellationRequested();
    }

    public static bool DropsTaskStoredInArgument(Task argument, bool replace)
    {
        if (replace)
            argument = Task.Delay(1);
        return argument.IsCompleted;
    }

    public static Task ReturnsTaskStoredInArgument(Task argument, bool replace)
    {
        if (replace)
            argument = Task.Delay(1);
        return argument;
    }

    private static Task firstOwner, secondOwner;

    public static void StoresThroughStaticAddress(bool select)
    {
        ref Task slot = ref (select ? ref firstOwner : ref secondOwner);
        slot = Task.Delay(1);
    }

    public static bool DropsTaskStoredThroughLocalAlias(bool select)
    {
        Task first = null, second = null;
        ref Task slot = ref (select ? ref first : ref second);
        slot = Task.Delay(1);
        return slot.IsCompleted;
    }

    public static Task ReturnsTaskStoredThroughLocalAlias(bool select)
    {
        Task first = null, second = null;
        ref Task slot = ref (select ? ref first : ref second);
        slot = Task.Delay(1);
        return slot;
    }

    private static ValueTask ProduceValueTask() => new(Task.Delay(1));

    public static Task DropsValueTaskWhenReset()
    {
        ValueTask pending = ProduceValueTask();
        ref ValueTask slot = ref pending;
        slot = default;
        return slot.AsTask();
    }

    public static void PollingInRejectedFilter(CancellationToken token)
    {
        while (true)
        {
            try { throw new InvalidOperationException(); }
            catch (InvalidOperationException) when (token.IsCancellationRequested) { return; }
            catch (InvalidOperationException) { }
        }
    }

    public static void PollingWithOnlyInterlockedRead(CancellationToken token, ref long observed)
    {
        while (!token.IsCancellationRequested)
            _ = Interlocked.Read(ref observed);
    }

    public static void PollingWithOnlyVolatileRead(CancellationToken token, ref long observed)
    {
        while (!token.IsCancellationRequested)
            _ = Volatile.Read(ref observed);
    }

    public static void PollingWithInterlockedWrite(CancellationToken token, ref long observed)
    {
        while (!token.IsCancellationRequested)
            _ = Interlocked.Increment(ref observed);
    }

    public static async Task RefAliasClearsLockTakenAsync(object gate, bool selectGuard)
    {
        bool lockTaken = false;
        bool other = false;
        Monitor.Enter(gate, ref lockTaken);
        {
            ref bool alias = ref (selectGuard ? ref lockTaken : ref other);
            alias = false;
        }
        if (lockTaken)
            Monitor.Exit(gate);
        await Task.Yield();
    }

    public static async Task UnaliasedLockTakenAsync(object gate)
    {
        bool lockTaken = false;
        Monitor.Enter(gate, ref lockTaken);
        if (lockTaken)
            Monitor.Exit(gate);
        await Task.Yield();
    }

    public static bool DropsObservedTask() => Task.Delay(1).IsCompleted;

    public static void DropsConfiguredTask()
    {
#if INSERT_UNRELATED
        GC.KeepAlive("unrelated");
#endif
        _ = Task.Delay(1).ConfigureAwait(false);
    }

    public static Task RepeatedTaskFactory()
    {
#if INSERT_UNRELATED
        GC.KeepAlive("unrelated");
#endif
        _ = Task.Delay(1);
#if INSERT_UNRELATED
        _ = Task.Delay(2);
#endif
        return Task.Delay(3);
    }

    public static Task SwappedTaskFactory()
    {
#if INSERT_UNRELATED
        _ = Task.Delay(3);
        return Task.Delay(1);
#else
        _ = Task.Delay(1);
        return Task.Delay(3);
#endif
    }

    public static void CollidingTaskFactory(object marker)
    {
#if INSERT_UNRELATED
        GC.KeepAlive("second");
        GC.KeepAlive(marker);
        _ = Task.Delay(1);
#endif
        GC.KeepAlive("first");
        _ = Task.Delay(1);
        GC.KeepAlive(marker);
#if !INSERT_UNRELATED
        GC.KeepAlive("second");
        GC.KeepAlive(marker);
        _ = Task.Delay(1);
#endif
    }

    private static void KeepSlot(ref int value) => GC.KeepAlive(value);

    public static Task RenumberedLocalTaskFactory()
    {
#if INSERT_UNRELATED
        int other = 5;
        KeepSlot(ref other);
#endif
        int delay = 7;
        KeepSlot(ref delay);
        _ = Task.Delay(delay);
#if INSERT_UNRELATED
        KeepSlot(ref other);
#endif
        return Task.Delay(3);
    }

    public static bool DropsWaitAsyncTask() => Task.Delay(1).WaitAsync(TimeSpan.FromSeconds(1)).IsCompleted;

    public static Task ReturnsOnlyOriginalTask()
    {
        Task work = Task.Delay(1);
        _ = work.WaitAsync(TimeSpan.FromSeconds(1));
        return work;
    }

    public static bool DropsValueTaskAsTask() => new ValueTask(Task.Delay(1)).AsTask().IsCompleted;

    public static void DropsAwaiter() => _ = Task.Delay(1).GetAwaiter();

    public static async Task AwaitsObservedTask()
    {
        Task work = Task.Delay(1);
        _ = work.IsCompleted;
        await work.ConfigureAwait(false);
    }

    public static Task ReturnsProxyOnly() => Task.Run(static () => { }).WaitAsync(TimeSpan.FromSeconds(1));

    public static async Task AwaitsProxyOnly()
    {
#if INSERT_UNRELATED
        GC.KeepAlive("unrelated");
#endif
        await Task.Run(static () => { }).WaitAsync(TimeSpan.FromSeconds(1)).ConfigureAwait(false);
    }

    public static Task ReturnsProxyAndTransfersOriginal(Action<Task> owner)
    {
        Task work = Task.Run(static () => { });
        owner(work);
        return work.WaitAsync(TimeSpan.FromSeconds(1));
    }

    public static Task ReturnsConvertedTask() => new ValueTask(Task.Delay(1)).AsTask();

    private sealed class Failure<T> : Exception;

    public static void RethrowPastDifferentInstantiation(Action operation)
    {
        Task pending = Task.Delay(1);
        try
        {
            try
            {
                operation();
            }
            catch (Failure<int>)
            {
                throw;
            }
        }
        catch (Failure<string>)
        {
        }
        GC.KeepAlive(pending);
    }

    public static void Work(int[,] array) => _ = Task.Delay(1);

    public static void Work(int[,,] array) => _ = Task.Delay(1);

    public static void BlockRank(int[,] _, Task work) => work.Wait();
    public static void BlockRank(int[,,] _, Task work) => work.Wait();

    public static void PollRank(int[,] _, CancellationToken token)
    {
        while (!token.IsCancellationRequested) { }
    }

    public static void PollRank(int[,,] _, CancellationToken token)
    {
        while (!token.IsCancellationRequested) { }
    }

    public static Task LosesTaskOnFailedTypeTest()
    {
        object pending = Task.Delay(1);
        if (pending is Task<int> typed)
        {
            return typed;
        }

        return null;
    }

    private static Task ProduceTask() => Task.Delay(1);
    private static TimeSpan WaitDuration() => TimeSpan.FromSeconds(1);

    public static unsafe void DiscardsIndirectResult()
    {
        delegate* managed<Task> call = &ProduceTask;
        _ = call();
    }

    public static unsafe Task ReturnsIndirectResult()
    {
        delegate* managed<Task> call = &ProduceTask;
        return call();
    }

    public static unsafe Task LosesTaskBelowIndirectArguments()
    {
        delegate* managed<TimeSpan> duration = &WaitDuration;
        return Task.Delay(1).WaitAsync(duration());
    }

    public static void CanSkipWorkWhilePolling(CancellationToken token, bool doWork, Action work)
    {
        while (!token.IsCancellationRequested)
        {
            if (doWork)
                work();
        }
    }

    public static void WorksInFinallyWhileCheckingCancellation(CancellationToken token, Action work)
    {
        while (true)
        {
            try
            {
                if (token.IsCancellationRequested)
                    return;
            }
            finally
            {
                work();
            }
        }
    }

    public static void PollsTaskInFinally(Task work, bool keep)
    {
        while (keep)
        {
            try
            {
                if (work == null)
                    return;
            }
            finally
            {
                _ = work!.IsCompleted;
            }
        }
    }

    public static class GenericOwner<T> where T : notnull
    {
        public static class Nested<U>
        {
            public static ref readonly Dictionary<T, U[,]> Signature<UUnused>(ref Dictionary<T, U[,]> value)
            {
                _ = Task.Delay(1);
                return ref value;
            }
        }
    }

    public static void NullDispatchLosesTask()
    {
        Task pending = Task.Delay(1);
        Action<Task> sink = null!;
        try
        {
            sink(pending);
        }
        catch (NullReferenceException)
        {
        }
    }

    public static Task TaskReturnedAfterFilter(Action action, Func<bool> filter)
    {
        Task pending = Task.Delay(1);
        try
        {
            action();
        }
        catch (InvalidOperationException) when (filter())
        {
        }
        return pending;
    }

    public static Task TaskReturnedAfterTypedRethrow()
    {
        Task pending = Task.Delay(1);
        try
        {
            try
            {
                throw new InvalidOperationException();
            }
            catch (InvalidOperationException)
            {
                throw;
            }
        }
        catch (InvalidOperationException)
        {
            return pending;
        }
    }
}
