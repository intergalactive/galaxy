package Galaxy.Architecture.Tests

import Galaxy.Architecture.Metadata
import Galaxy.Testing.Common
import System
import System.Collections.Generic
import System.IO
import System.Linq
import System.Threading.Tasks
import Xunit

public class AsyncViolationsFixtureHost : IAsyncLifetime {
    private let directory TestTempDirectory = TestTempDirectory("async-violations")
    private var output string = ""

    public async func InitializeAsync() Task {
        output = await FixtureTools.Build("AsyncViolations", directory.Path)
    }

    public func Open() ManagedAssembly -> ManagedAssembly(Path.Combine(output, "AsyncViolations.dll"))

    public func DisposeAsync() Task {
        directory.Dispose()
        return Task.CompletedTask
    }
}

public class AsyncDisciplineTests : IClassFixture[AsyncViolationsFixtureHost] {
    private let fixture AsyncViolationsFixtureHost

    public init(fixture AsyncViolationsFixtureHost) {
        this.fixture = fixture
    }

    @Fact
    public func DiscardedSpawnCallsAreReportedWithoutFlaggingRetainedOrAwaitedSpawns() {
        using let assembly = fixture.Open()
        let violations = AsyncDiscipline.CheckAssembly(assembly, BlockingAllowlist.Empty())
        let discarded = violations.Where(v -> v.StartsWith("DiscardedTask:", StringComparison.Ordinal)).ToArray()
        let report = string.Join("\n", discarded)

        Assert.Contains("AsyncViolations|Fixture.Async.AsyncViolationsFixture|DiscardTaskRun discards System.Threading.Tasks.Task::Run", report, StringComparison.Ordinal)
        Assert.Contains("AsyncViolations|Fixture.Async.AsyncViolationsFixture|DiscardGenericTaskRun discards System.Threading.Tasks.Task::Run", report, StringComparison.Ordinal)
        Assert.Contains("AsyncViolations|Fixture.Async.AsyncViolationsFixture|DiscardTaskFactoryStartNew discards System.Threading.Tasks.TaskFactory::StartNew", report, StringComparison.Ordinal)
        Assert.Contains("AsyncViolations|Fixture.Async.AsyncViolationsFixture|DiscardOwnedTaskSpawn discards Galaxy.Base.Concurrency.OwnedTaskScope::Spawn", report, StringComparison.Ordinal)
        Assert.Contains("AsyncViolations|Fixture.Async.AsyncViolationsFixture|DiscardGenericOwnedTaskSpawn discards Galaxy.Base.Concurrency.OwnedTaskScope::Spawn", report, StringComparison.Ordinal)
        Assert.Contains("AsyncViolations|Fixture.Async.AsyncViolationsFixture|DiscardValueTaskMethod discards Fixture.Async.AsyncViolationsFixture::ProduceValueTaskAsync", report, StringComparison.Ordinal)

        Assert.DoesNotContain("AwaitedTaskRunAsync", report, StringComparison.Ordinal)
        Assert.DoesNotContain("ReturnedOwnedTaskSpawn", report, StringComparison.Ordinal)
    }

    @Fact
    public func BlockingWaitsAreReportedUnlessExplicitlyAllowlisted() {
        using let assembly = fixture.Open()
        let withoutAllowlist = AsyncDiscipline.CheckAssembly(assembly, BlockingAllowlist.Empty())
            .Where(v -> v.StartsWith("BlockingWait:", StringComparison.Ordinal))
            .ToArray()
        let report = string.Join("\n", withoutAllowlist)

        Assert.Contains("AsyncViolations|Fixture.Async.AsyncViolationsFixture|CallTaskWait calls System.Threading.Tasks.Task::Wait", report, StringComparison.Ordinal)
        Assert.Contains("AsyncViolations|Fixture.Async.AsyncViolationsFixture|CallTaskWaitAll calls System.Threading.Tasks.Task::WaitAll", report, StringComparison.Ordinal)
        Assert.Contains("AsyncViolations|Fixture.Async.AsyncViolationsFixture|CallTaskWaitAny calls System.Threading.Tasks.Task::WaitAny", report, StringComparison.Ordinal)
        Assert.Contains("AsyncViolations|Fixture.Async.AsyncViolationsFixture|CallTaskResult calls System.Threading.Tasks.Task`1::get_Result", report, StringComparison.Ordinal)
        Assert.Contains("AsyncViolations|Fixture.Async.AsyncViolationsFixture|CallTaskAwaiterGetResult calls System.Runtime.CompilerServices.TaskAwaiter::GetResult", report, StringComparison.Ordinal)
        Assert.Contains("AsyncViolations|Fixture.Async.AsyncViolationsFixture|CallValueTaskAwaiterGetResult calls System.Runtime.CompilerServices.ValueTaskAwaiter::GetResult", report, StringComparison.Ordinal)
        Assert.Contains("AsyncViolations|Fixture.Async.AsyncViolationsFixture|CallThreadSleep calls System.Threading.Thread::Sleep", report, StringComparison.Ordinal)
        Assert.Contains("AsyncViolations|Fixture.Async.AsyncViolationsFixture|CallTaskAwaiterGetResultInsideAsync calls System.Runtime.CompilerServices.TaskAwaiter::GetResult", report, StringComparison.Ordinal)
        Assert.Contains("AsyncViolations|Fixture.Async.AsyncViolationsFixture|CallTaskAwaiterGetResultAfterSameTypeAwaitAsync calls System.Runtime.CompilerServices.TaskAwaiter::GetResult", report, StringComparison.Ordinal)

        // Legitimate compiler-generated await resumes must never be flagged as blocking waits.
        Assert.DoesNotContain("LegitimateAwaitsAsync", report, StringComparison.Ordinal)
        Assert.DoesNotContain("AwaitedTaskRunAsync", report, StringComparison.Ordinal)

        // Adding the exact blocking sites to an allowlist permits those sites while leaving others flagged.
        let allowlist = BlockingAllowlist.Parse([]string{
            "AsyncViolations|Fixture.Async.AsyncViolationsFixture|CallTaskWait|Fixture allowlist test",
            "AsyncViolations|Fixture.Async.AsyncViolationsFixture|CallTaskResult|Fixture allowlist test",
            "AsyncViolations|Fixture.Async.AsyncViolationsFixture|CallThreadSleep|Fixture allowlist test"
        })
        Assert.Empty(allowlist.FormatErrors)

        let withAllowlist = AsyncDiscipline.CheckAssembly(assembly, allowlist)
        let allowedReport = string.Join("\n", withAllowlist)

        Assert.DoesNotContain("BlockingWait: AsyncViolations|Fixture.Async.AsyncViolationsFixture|CallTaskWait ", allowedReport, StringComparison.Ordinal)
        Assert.DoesNotContain("BlockingWait: AsyncViolations|Fixture.Async.AsyncViolationsFixture|CallTaskResult ", allowedReport, StringComparison.Ordinal)
        Assert.DoesNotContain("BlockingWait: AsyncViolations|Fixture.Async.AsyncViolationsFixture|CallThreadSleep ", allowedReport, StringComparison.Ordinal)
        Assert.DoesNotContain("StaleBlockingAllowlist:", allowedReport, StringComparison.Ordinal)

        // Unallowlisted blocking sites remain reported.
        Assert.Contains("BlockingWait: AsyncViolations|Fixture.Async.AsyncViolationsFixture|CallTaskWaitAll ", allowedReport, StringComparison.Ordinal)
        Assert.Contains("BlockingWait: AsyncViolations|Fixture.Async.AsyncViolationsFixture|CallTaskAwaiterGetResult ", allowedReport, StringComparison.Ordinal)
    }

    @Fact
    public func AllowlistRejectsMissingRationaleDuplicatesAndStaleEntries() {
        let invalid = BlockingAllowlist.Parse([]string{
            "AsyncViolations|Fixture.Async.AsyncViolationsFixture|CallThreadSleep|",
            "AsyncViolations|Fixture.Async.AsyncViolationsFixture|CallThreadSleep",
            "AsyncViolations|Fixture.Async.AsyncViolationsFixture|CallTaskWait|Valid rationale",
            "AsyncViolations|Fixture.Async.AsyncViolationsFixture|CallTaskWait|Duplicate entry"
        })
        Assert.Equal(3, invalid.FormatErrors.Length)

        using let assembly = fixture.Open()
        let staleList = BlockingAllowlist.Parse([]string{
            "AsyncViolations|Fixture.Async.AsyncViolationsFixture|NonExistentMethod|No longer needed"
        })
        Assert.Empty(staleList.FormatErrors)
        let violations = AsyncDiscipline.CheckAssembly(assembly, staleList)
        Assert.Contains("StaleBlockingAllowlist: AsyncViolations|Fixture.Async.AsyncViolationsFixture|NonExistentMethod", violations)
    }

    @Fact
    public func SyncLocksHeldAcrossAwaitAreReportedWhileReleasedLocksPass() {
        using let assembly = fixture.Open()
        let violations = AsyncDiscipline.CheckAssembly(assembly, BlockingAllowlist.Empty())
            .Where(v -> v.StartsWith("SyncLockAcrossAwait:", StringComparison.Ordinal))
            .ToArray()
        let report = string.Join("\n", violations)

        Assert.Contains("AsyncViolations|Fixture.Async.AsyncViolationsFixture|MonitorEnterAcrossAwaitAsync holds Monitor across await suspension", report, StringComparison.Ordinal)
        Assert.Contains("AsyncViolations|Fixture.Async.AsyncViolationsFixture|MonitorTryEnterAcrossAwaitAsync holds Monitor across await suspension", report, StringComparison.Ordinal)
        Assert.Contains("AsyncViolations|Fixture.Async.AsyncViolationsFixture|MonitorTryEnterRefBoolAcrossAwaitAsync holds Monitor across await suspension", report, StringComparison.Ordinal)
        Assert.Contains("AsyncViolations|Fixture.Async.AsyncViolationsFixture|ReaderWriterReadAcrossAwaitAsync holds ReaderWriterLockSlim(Read) across await suspension", report, StringComparison.Ordinal)
        Assert.Contains("AsyncViolations|Fixture.Async.AsyncViolationsFixture|ReaderWriterWriteAcrossAwaitAsync holds ReaderWriterLockSlim(Write) across await suspension", report, StringComparison.Ordinal)
        Assert.Contains("AsyncViolations|Fixture.Async.AsyncViolationsFixture|SpinLockAcrossAwaitAsync holds SpinLock across await suspension", report, StringComparison.Ordinal)

        // Locks released before await must NOT produce false positives.
        Assert.DoesNotContain("LockBeforeAndAfterAwaitAsync", report, StringComparison.Ordinal)
        Assert.DoesNotContain("ManualMonitorReleasedBeforeAwaitAsync", report, StringComparison.Ordinal)
        Assert.DoesNotContain("TryEnterReleasedBeforeAwaitAsync", report, StringComparison.Ordinal)
        Assert.DoesNotContain("ReaderWriterReleasedBeforeAwaitAsync", report, StringComparison.Ordinal)
        Assert.DoesNotContain("TryEnterRefBoolReleasedBeforeAwaitAsync", report, StringComparison.Ordinal)
        Assert.DoesNotContain("SpinLockReleasedBeforeAwaitAsync", report, StringComparison.Ordinal)
    }

    @Fact
    public async func CompilerRejectsAwaitInsideLockWithGS0575() Task {
        using let directory = TestTempDirectory("await-inside-lock")
        let result = await FixtureTools.TryBuild("AwaitInsideLock", directory.Path)
        let combined = result.StdoutUtf8 + "\n" + result.StderrUtf8
        Assert.NotEqual(0, result.ExitCode)
        Assert.Contains("GS0575", combined, StringComparison.Ordinal)
    }

    @Fact
    public func ILDecoderHandlesEveryDefinedILOpCode() {
        for opCode in Enum.GetValues[System.Reflection.Metadata.ILOpCode]() {
            Assert.True(
                ILDecoder.TryGetOperandEncoding(opCode, out let _),
                "Missing ILOpCode operand encoding for $opCode (0x${int32(opCode):X4})."
            )
        }
    }
}
