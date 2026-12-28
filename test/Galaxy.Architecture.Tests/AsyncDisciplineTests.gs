package Galaxy.Architecture.Tests

import Galaxy.Architecture.Metadata
import Galaxy.Base.Concurrency
import Galaxy.Testing.Common
import System
import System.Collections.Generic
import System.IO
import System.Linq
import System.Reflection
import System.Reflection.Emit
import System.Reflection.Metadata
import System.Reflection.Metadata.Ecma335
import System.Threading.Tasks
import Xunit

public class AsyncViolationsFixtureHost : IAsyncLifetime {
    private let directory TestTempDirectory = TestTempDirectory("async-violations")
    private var output string = ""

    public async func InitializeAsync() Task {
        output = await FixtureTools.Build("AsyncViolations", directory.Path)
    }

    public func Open(name string = "AsyncViolations") ManagedAssembly -> ManagedAssembly(Path.Combine(output, "$name.dll"))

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
    public func ExceptionAndJoinPathsCannotHideHeldLocks() {
        using let assembly = fixture.Open()
        let report = string.Join("\n", AsyncDiscipline.CheckAssembly(assembly, BlockingAllowlist.Empty())
            .Where(v -> v.StartsWith("SyncLockAcrossAwait:", StringComparison.Ordinal)))

        Assert.Contains("|DivideBeforeReleaseAcrossAwaitAsync(Int32):System.Threading.Tasks.Task holds Monitor", report, StringComparison.Ordinal)
        Assert.Contains("|JoinedLockTakenAcrossAwaitAsync(Boolean):System.Threading.Tasks.Task holds Monitor", report, StringComparison.Ordinal)
        Assert.Contains("|ReboundReceiverAcrossAwaitAsync(Boolean):System.Threading.Tasks.Task holds Monitor", report, StringComparison.Ordinal)
        Assert.DoesNotContain("|ReleasedLoopLockBeforeAwaitAsync(", report, StringComparison.Ordinal)
        let scoped = AsyncDiscipline.CheckAsyncMethod(assembly, "Fixture.Async.AsyncViolationsFixture", "JoinedLockTakenAcrossAwaitAsync")
        Assert.Equal(report.Split('\n').Where(v -> v.Contains("|JoinedLockTakenAcrossAwaitAsync(", StringComparison.Ordinal)),
            scoped.Where(v -> v.StartsWith("SyncLockAcrossAwait:", StringComparison.Ordinal)))
    }

    @Fact
    public func RefAliasCannotProveMonitorWasReleased() {
        using let assembly = fixture.Open("RethrowFixture")
        let report = string.Join("\n", AsyncDiscipline.CheckAssembly(assembly, BlockingAllowlist.Empty())
            .Where(v -> v.StartsWith("SyncLockAcrossAwait:", StringComparison.Ordinal)))
        Assert.True(report.Contains("|RefAliasClearsLockTakenAsync(Object, Boolean):System.Threading.Tasks.Task holds Monitor", StringComparison.Ordinal), report)
        Assert.DoesNotContain("|UnaliasedLockTakenAsync(", report, StringComparison.Ordinal)
    }

    @Fact
    public func ObservationsDoNotConsumeTasksAndWrappersCarryTheirObligation() {
        using let assembly = fixture.Open("RethrowFixture")
        let report = string.Join("\n", AsyncDiscipline.CheckAssembly(assembly, BlockingAllowlist.Empty())
            .Where(v -> v.StartsWith("DiscardedTask:", StringComparison.Ordinal)))
        for method in []string{"DropsObservedTask", "DropsConfiguredTask", "DropsWaitAsyncTask", "DropsAwaiter", "ReturnsOnlyOriginalTask"} {
            Assert.Contains("|$method()", report, StringComparison.Ordinal)
        }

        Assert.Contains("|DropsValueTaskAsTask():Boolean discards System.Threading.Tasks.ValueTask::.ctor", report, StringComparison.Ordinal)
        Assert.DoesNotContain("|AwaitsObservedTask(", report, StringComparison.Ordinal)
        Assert.DoesNotContain("|ReturnsConvertedTask(", report, StringComparison.Ordinal)
    }

    @Fact
    public func SettlingWaitAsyncDoesNotDischargeTheOriginalTask() {
        using let assembly = fixture.Open("RethrowFixture")
        let report = string.Join("\n", AsyncDiscipline.CheckAssembly(assembly, BlockingAllowlist.Empty()))
        for method in []string{"ReturnsProxyOnly", "AwaitsProxyOnly"} {
            Assert.Contains("|$method():System.Threading.Tasks.Task discards System.Threading.Tasks.Task::Run", report, StringComparison.Ordinal)
            Assert.DoesNotContain("|$method():System.Threading.Tasks.Task discards System.Threading.Tasks.Task::WaitAsync", report, StringComparison.Ordinal)
        }
        Assert.DoesNotContain("|ReturnsProxyAndTransfersOriginal(", report, StringComparison.Ordinal)
    }

    @Fact
    public func BranchBypassingReadinessAndResumeCannotExemptGetResult() {
        using let assembly = fixture.Open()
        let names = UninstantiatedTypeNames(assembly)
        let typeDef = assembly.Metadata.TypeDefinitions.Select(handle -> assembly.Metadata.GetTypeDefinition(handle))
            .First(candidate -> assembly.TypeName(candidate).Contains("<ReturnAwaitWithUsingAsync>", StringComparison.Ordinal))
        let machine = assembly.TypeName(typeDef)
        let method = typeDef.GetMethods().Select(handle -> assembly.Metadata.GetMethodDefinition(handle))
            .First(candidate -> assembly.Metadata.GetString(candidate.Name) == "MoveNext")
        let body = ILDecoder.Decode(assembly, method)!!
        let recognized = CompilerAwaits(body, names, machine)
        let result = Assert.Single(recognized.Results)
        let resumeJoin = Assert.Single(recognized.Continuations.Values)
        let schedule = Assert.Single(recognized.Continuations.Keys)
        let restore = body.Instructions.First(inst -> inst.BranchTarget > body.Instructions[schedule].Offset &&
            inst.BranchTarget < body.Instructions[resumeJoin].Offset).BranchTarget

        // Add an alternate branch before the await without changing its local lowering.
        for offset in []int32{restore, body.Instructions[resumeJoin].Offset, body.Instructions[result].Offset} {
            let instructions = body.Instructions.ToArray()
            let before = instructions[3]
            instructions[3] = ILInstruction(before.Offset, before.NextOffset, ILOpCode.Br, before.Token,
                offset, Array.Empty[int32](), -1)
            let bypass = DecodedMethodBody(instructions, body.ExceptionRegions)
            Assert.DoesNotContain(result, CompilerAwaits(bypass, names, machine).Results)
        }
    }

    @Fact
    public func TaskOwnershipCanTransferInFinallyAndCatch() {
        using let assembly = fixture.Open()
        let report = string.Join("\n", AsyncDiscipline.CheckAssembly(assembly, BlockingAllowlist.Empty())
            .Where(v -> v.StartsWith("DiscardedTask:", StringComparison.Ordinal)))

        Assert.DoesNotContain("|TaskRetainedInFinally(", report, StringComparison.Ordinal)
        Assert.DoesNotContain("|TaskReturnedFromCatch(", report, StringComparison.Ordinal)
    }

    @Fact
    public func NestedCleanupWithoutProvenContinuationReportsBothGates() {
        using let assembly = fixture.Open()
        let report = string.Join("\n", AsyncDiscipline.CheckAssembly(assembly, BlockingAllowlist.Empty()))
        Assert.Contains("|NestedCleanupCannotProveLockSafetyAsync():System.Threading.Tasks.Task cannot prove lock safety after nested exceptional cleanup", report, StringComparison.Ordinal)
        Assert.Contains("|TaskOwnershipUnprovenAfterNestedCleanup():System.Threading.Tasks.Task cannot prove task ownership after nested exceptional cleanup", report, StringComparison.Ordinal)
    }

    @Fact
    public func ImplicitEscapeAnalyzesFinallyEvenWithoutNormalExit() {
        using let assembly = fixture.Open()
        let report = string.Join("\n", AsyncDiscipline.CheckAssembly(assembly, BlockingAllowlist.Empty()))
        Assert.Contains("|DiscardedTaskInExceptionalCleanup(System.Action):Void discards System.Threading.Tasks.Task::Delay", report, StringComparison.Ordinal)
    }

    @Fact
    public func IdenticallyTypedOuterCatchHandlesRethrow() {
        using let assembly = fixture.Open("RethrowFixture")
        let report = string.Join("\n", AsyncDiscipline.CheckAssembly(assembly, BlockingAllowlist.Empty()))
        Assert.DoesNotContain("|TaskReturnedAfterTypedRethrow(", report, StringComparison.Ordinal)
        Assert.Contains("|RethrowPastDifferentInstantiation(System.Action):Void discards System.Threading.Tasks.Task::Delay", report, StringComparison.Ordinal)
    }

    @Fact
    public func FailedDispatchDoesNotConsumeTaskArgument() {
        using let assembly = fixture.Open("RethrowFixture")
        let report = string.Join("\n", AsyncDiscipline.CheckAssembly(assembly, BlockingAllowlist.Empty()))
        Assert.Contains("|NullDispatchLosesTask():Void discards System.Threading.Tasks.Task::Delay", report, StringComparison.Ordinal)
    }

    @Fact
    public func UnmodeledFilterRejectionDoesNotPassSilently() {
        using let assembly = fixture.Open("RethrowFixture")
        let report = string.Join("\n", AsyncDiscipline.CheckAssembly(assembly, BlockingAllowlist.Empty()))
        Assert.Contains("cannot prove task ownership after exception filter rejection", report, StringComparison.Ordinal)
    }

    @Fact
    public func SuppressionsRequireReasonAndMatchOnlyExactDiagnostics() {
        using let assembly = fixture.Open()
        let diagnostics = AsyncDiscipline.CheckDiagnostics([]ManagedAssembly{assembly}, BlockingAllowlist.Empty())
        let exact = diagnostics.First(v -> v.Text.Contains("|NestedCleanupCannotProveLockSafetyAsync(", StringComparison.Ordinal))
        let other = diagnostics.First(v -> v.Text.Contains("|DiscardedTaskInExceptionalCleanup(", StringComparison.Ordinal))
        let report = AsyncSuppressions.Apply(diagnostics, []string{
            "${exact.Key} | Fixture: verify exact diagnostic matching.",
            "${other.Key} | ",
            "${other.Key} changed | Fixture: verify stale entries fail."
        })
        Assert.DoesNotContain(exact.Report(), report)
        Assert.Contains(other.Report(), report)
        Assert.Contains("StaleAsyncSuppression: ${other.Key} changed", report)
        Assert.Contains(report, v -> v.StartsWith("Async suppression line 2:", StringComparison.Ordinal))
    }

    @Fact
    public func SuppressionIdentifiesOneOverloadAndRejectsAmbiguousMatches() {
        using let assembly = fixture.Open("RethrowFixture")
        let diagnostics = AsyncDiscipline.CheckDiagnostics([]ManagedAssembly{assembly}, BlockingAllowlist.Empty())
            .Where(v -> v.Text.Contains("|Work(", StringComparison.Ordinal)).ToArray()

        let exact = Assert.Single(diagnostics.Where(v -> v.Key!!.Contains("Int32[rank=2;", StringComparison.Ordinal)))
        let other = Assert.Single(diagnostics.Where(v -> v.Key!!.Contains("Int32[rank=3;", StringComparison.Ordinal)))
        let lines = []string{"${exact.Key} | Fixture: suppress one array overload."}
        let remaining = AsyncSuppressions.Apply(diagnostics, lines)
        Assert.Equal(other.Report(), Assert.Single(remaining))

        let ambiguous = AsyncSuppressions.Apply([]AsyncDiagnostic{exact, exact}, lines)
        Assert.Equal(2, ambiguous.Count(v -> v == exact.Report()))
        Assert.Contains("AmbiguousAsyncSuppression: ${exact.Key} matches 2 findings", ambiguous)
    }

    @Fact
    public func CandidateMigratesOnlyExactUniqueMatchesAndDoesNotApproveNewFindings() {
        let diagnostics = []AsyncDiagnostic{
            AsyncDiagnostic("existing", "z", "oldZ"),
            AsyncDiagnostic("new", "b"),
            AsyncDiagnostic("migrated", "a", "oldA"),
            AsyncDiagnostic("ambiguous one", "c", "oldC"),
            AsyncDiagnostic("ambiguous two", "c", "oldC"),
            AsyncDiagnostic("unkeyed", nil)
        }
        let lines = []string{"oldA | legacy reason", "oldC | ambiguous", "z | current reason", "stale | removed"}
        let candidate = AsyncSuppressions.Candidate(diagnostics, lines)
            .Where(line -> !line.StartsWith("#", StringComparison.Ordinal)).ToArray()
        Assert.Equal([]string{"a | legacy reason", "b | ", "z | current reason"}, candidate)
        let report = AsyncSuppressions.Apply(diagnostics, lines)
        Assert.Contains("StaleAsyncSuppression: oldA", report)
        Assert.Contains(diagnostics[2].Report(), report)
        Assert.Contains("Async suppressions must be sorted by key (ordinal).", report)
    }

    @Fact
    public func SuppressionKeyIncludesNestedGenericMethodAndModifiedByRefSignature() {
        using let assembly = fixture.Open("RethrowFixture")
        let diagnostics = AsyncDiscipline.CheckDiagnostics([]ManagedAssembly{assembly}, BlockingAllowlist.Empty())
        let finding = Assert.Single(diagnostics.Where(v -> v.Text.Contains("|Signature``1(", StringComparison.Ordinal)))
        let key = finding.Key!!
        Assert.Contains("|RethrowFixture+GenericOwner`1+Nested`1|Signature", key, StringComparison.Ordinal)
        Assert.Contains("Dictionary`2<!0, !1[rank=2;", key, StringComparison.Ordinal)
        Assert.Contains(">&):modreq(", key, StringComparison.Ordinal)
        Assert.Contains("InAttribute)", key, StringComparison.Ordinal)
        Assert.Contains(">&|body:call:", key, StringComparison.Ordinal)
    }

    @Fact
    public async func SuppressionsSurviveUnrelatedEditsButRejectExtraAndSwappedCalls() Task {
        using let artifacts = TestTempDirectory("suppression-rebuild")
        let project = Path.ChangeExtension(FixtureTools.Project("RethrowFixture"), ".csproj")
        let _ = await FixtureTools.Run(RepoPaths.ResolveDotnetPath(), []string{
            "build", project, "-c", "Release", "-nr:false", "-p:UseArtifactsOutput=true",
            "-p:ArtifactsPath=${artifacts.Path}", "-p:DefineConstants=INSERT_UNRELATED"
        })
        using let original = fixture.Open("RethrowFixture")
        using let rebuilt = ManagedAssembly(Path.Combine(artifacts.Path, "bin", "RethrowFixture", "release", "RethrowFixture.dll"))
        Assert.Equal(original.Name, rebuilt.Name)
        Assert.NotEqual(MethodToken(original, "DropsConfiguredTask"), MethodToken(rebuilt, "DropsConfiguredTask"))
        Assert.NotEqual(MethodToken(original, "AwaitsProxyOnly"), MethodToken(rebuilt, "AwaitsProxyOnly"))

        let originalDiagnostics = AsyncDiscipline.CheckDiagnostics([]ManagedAssembly{original}, BlockingAllowlist.Empty())
        let rebuiltDiagnostics = AsyncDiscipline.CheckDiagnostics([]ManagedAssembly{rebuilt}, BlockingAllowlist.Empty())
        let before = InsertionFixtureDiagnostics(originalDiagnostics)
        let after = InsertionFixtureDiagnostics(rebuiltDiagnostics)
        Assert.Equal(2, before.Length)
        Assert.Equal(2, after.Length)
        for finding in before {
            let unchanged = Assert.Single(after.Where(v -> v.Key == finding.Key))
            Assert.NotEqual(finding.LegacyKey, unchanged.LegacyKey)
        }
        let lines = before.Select(finding -> "${finding.Key} | Fixture: unrelated edit.")
            .OrderBy(line -> line, StringComparer.Ordinal).ToArray()
        Assert.Empty(AsyncSuppressions.Apply(after, lines))

        let originalDiscard = Assert.Single(TaskFactoryFindings(originalDiagnostics, "RepeatedTaskFactory"))
        let rebuiltDiscards = TaskFactoryFindings(rebuiltDiagnostics, "RepeatedTaskFactory")
        Assert.Equal(2, rebuiltDiscards.Length)
        let newDiscard = Assert.Single(rebuiltDiscards.Where(v -> v.Key != originalDiscard.Key))
        let reviewed = []string{"${originalDiscard.Key} | Fixture: one reviewed discard."}
        Assert.Equal(newDiscard.Report(), Assert.Single(AsyncSuppressions.Apply(rebuiltDiscards, reviewed)))
        Assert.Contains("StaleAsyncSuppression: ${originalDiscard.Key}", AsyncSuppressions.Apply([]AsyncDiagnostic{}, reviewed))

        let originalSwap = Assert.Single(TaskFactoryFindings(originalDiagnostics, "SwappedTaskFactory"))
        let changedSwap = Assert.Single(TaskFactoryFindings(rebuiltDiagnostics, "SwappedTaskFactory"))
        Assert.Equal(originalSwap.LegacyKey, changedSwap.LegacyKey)
        let swappedReport = AsyncSuppressions.Apply([]AsyncDiagnostic{changedSwap},
            []string{"${originalSwap.Key} | Fixture: only the original discard was reviewed."})
        Assert.Contains(changedSwap.Report(), swappedReport)
        Assert.Contains("StaleAsyncSuppression: ${originalSwap.Key}", swappedReport)

        let originalCollision = TaskFactoryFindings(originalDiagnostics, "CollidingTaskFactory")
        let changedCollision = TaskFactoryFindings(rebuiltDiagnostics, "CollidingTaskFactory")
        Assert.Equal(2, originalCollision.Length)
        Assert.Equal(2, changedCollision.Length)
        let collisions = []string{
            "${originalCollision[0].Key} | Fixture: reviewed first marker.",
            "${originalCollision[1].Key} | Fixture: reviewed second marker."
        }
        Assert.Empty(AsyncSuppressions.Apply(originalCollision, collisions))
        let collisionReport = AsyncSuppressions.Apply(changedCollision, collisions)
        Assert.Equal(4, collisionReport.Length)
        for finding in originalCollision {
            Assert.Contains("StaleAsyncSuppression: ${finding.Key}", collisionReport)
        }
        for finding in changedCollision {
            Assert.Contains(finding.Report(), collisionReport)
        }

        let originalLocal = Assert.Single(TaskFactoryFindings(originalDiagnostics, "RenumberedLocalTaskFactory"))
        let changedLocal = Assert.Single(TaskFactoryFindings(rebuiltDiagnostics, "RenumberedLocalTaskFactory"))
        Assert.NotEqual(DelayArgumentSlot(original), DelayArgumentSlot(rebuilt))
        Assert.Empty(AsyncSuppressions.Apply([]AsyncDiagnostic{changedLocal},
            []string{"${originalLocal.Key} | Fixture: unrelated local slot added."}))
    }

    @Fact
    public async func ClosureSuppressionSurvivesRenumberingButNotAnEditAtTheSameIlOffset() Task {
        let parent = Path.Combine(RepoPaths.FindRepoRoot(), "artifacts")
        let _ = Directory.CreateDirectory(parent)
        using let artifacts = TestTempDirectory("closure-suppression", parent)
        let (original, originalIteratorTypes) = await CompileClosureFinding(artifacts.ChildPath("original"), false, 1)
        let (renumbered, renumberedIteratorTypes) = await CompileClosureFinding(artifacts.ChildPath("renumbered"), true, 1)
        let (changed, _) = await CompileClosureFinding(artifacts.ChildPath("changed"), true, 2)

        for member in []string{"Nested", "Parent", "Generic", "Literal", "Noncapturing", "UsesNoncapturing"} {
            let before = Assert.Single(ClosureFindings(original, member))
            let after = Assert.Single(ClosureFindings(renumbered, member))
            let modified = Assert.Single(ClosureFindings(changed, member))
            Assert.NotEqual(before.Text, after.Text)
            let key = before.Key!!
            if member == "Noncapturing" {
                Assert.Contains("<lambda_host_", before.Text, StringComparison.Ordinal)
            }
            Assert.Equal(key, after.Key)
            let suppression = []string{"$key | Fixture: same closure and IL."}
            Assert.Empty(AsyncSuppressions.Apply([]AsyncDiagnostic{after}, suppression))
            if member == "Nested" || member == "Literal" || member == "Noncapturing" {
                Assert.Contains(" at IL_", after.Text, StringComparison.Ordinal)
                Assert.Equal(after.Text, modified.Text)
                AssertStaleClosureSuppression(key, modified)
            }
        }
        let siblings = ClosureFindings(renumbered, "Siblings")
        Assert.Equal(2, siblings.Length)
        let first = Assert.Single(siblings.Where(v -> v.Key!!.Contains("|lambda:body.1:", StringComparison.Ordinal)))
        let survivor = Assert.Single(ClosureFindings(changed, "Siblings"))
        Assert.Contains("|lambda:body.1:", survivor.Key!!, StringComparison.Ordinal)
        AssertStaleClosureSuppression(first.Key!!, survivor)

        let iterators = ClosureFindings(renumbered, "Create")
        Assert.NotEqual(originalIteratorTypes, renumberedIteratorTypes)
        Assert.Equal(2, iterators.Length)
        let numeric = Assert.Single(iterators.Where(v -> v.Key!!.Contains("](Int32):", StringComparison.Ordinal)))
        let text = Assert.Single(iterators.Where(v -> v.Key!!.Contains("](String):", StringComparison.Ordinal)))
        for before in ClosureFindings(original, "Create") {
            Assert.Contains("|lambda:iterator.", before.Key!!, StringComparison.Ordinal)
            let after = Assert.Single(iterators.Where(v -> v.Key == before.Key))
            Assert.NotEqual(before.Text, after.Text)
        }
        Assert.Equal(2, ClosureFindings(original, "Create").Length)
        let remaining = Assert.Single(ClosureFindings(changed, "Create"))
        Assert.Equal(text.Key, remaining.Key)
        AssertStaleClosureSuppression(numeric.Key!!, remaining)
    }

    @Fact
    public func UnresolvedGeneratedOwnersDoNotReceiveSuppressionKeys() {
        using let assembly = fixture.Open("RethrowFixture")
        let findings = AsyncDiscipline.CheckDiagnostics([]ManagedAssembly{assembly}, BlockingAllowlist.Empty())
        let local = Assert.Single(findings.Where(v -> v.Text.Contains("<CallGeneratedLocal>g__", StringComparison.Ordinal)))
        Assert.Null(local.Key)
    }

    private func ClosureFindings(findings []AsyncDiagnostic, member string) []AsyncDiagnostic {
        return findings.Where(v -> v.Key?.Contains("|${member}[", StringComparison.Ordinal) == true).ToArray()
    }

    private func AssertStaleClosureSuppression(key string, changed AsyncDiagnostic) {
        let stale = AsyncSuppressions.Apply([]AsyncDiagnostic{changed}, []string{"$key | Fixture: stale closure."})
        Assert.Contains("StaleAsyncSuppression: $key", stale)
        Assert.Contains(changed.Report(), stale)
    }

    private async func CompileClosureFinding(
        directory string, insertUnrelated bool, adjustment int32
    ) Task[([]AsyncDiagnostic, string)] {
        let _ = Directory.CreateDirectory(directory)
        let project = Path.Combine(directory, "ClosureProbe.gsproj")
        File.WriteAllText(project, "<Project Sdk=\"Gsharp.NET.Sdk\"><PropertyGroup><OutputType>Library</OutputType></PropertyGroup></Project>")
        let unrelated = if insertUnrelated { "    public func Earlier(value int32) Action -> () -> GC.KeepAlive(value)" } else { "" }
        let unrelatedHost = if insertUnrelated { "    public func EarlierHost() Action -> () -> GC.KeepAlive(0)" } else { "" }
        let first = if adjustment == 1 { "() -> { let _ = Task.Delay(value) }, " } else { "" }
        let literal = if adjustment == 1 { "\\uD800" } else { "\\uFFFD" }
        let removedIterator = if adjustment == 1 {
            "    public func Create(value int32) sequence[Action] { yield () -> { let _ = Task.Delay(1) } }"
        } else { "" }
        File.WriteAllLines(Path.Combine(directory, "ClosureProbe.gs"), []string{
            "package Fixture",
            "import System",
            "import System.Threading.Tasks",
            "public class ClosureProbe {",
            unrelated,
            unrelatedHost,
            "    public func Nested(value int32) Func[Action] -> () -> {",
            "        return () -> { let _ = Task.Delay(value + $adjustment) }",
            "    }",
            "    public func Parent(value int32) Func[Action] -> () -> {",
            "        let _ = Task.Delay(value)",
            "        return () -> GC.KeepAlive(value)",
            "    }",
            "    public func Literal(value int32) Action -> () -> {",
            "        let _ = Task.Delay(value)",
            "        GC.KeepAlive(\"$literal\")",
            "    }",
            "    public func Noncapturing() Action -> () -> { let _ = Task.Delay($adjustment) }",
            "    public func UsesNoncapturing(value int32) Func[Action] -> () -> {",
            "        let _ = Task.Delay(value)",
            "        return () -> GC.KeepAlive(42)",
            "    }",
            "    public func Siblings(value int32) []Action -> []Action{$first() -> { let _ = Task.Delay(value) }}",
            removedIterator,
            "    public func Create(value string) sequence[Action] { yield () -> { let _ = Task.Delay(1) } }",
            "}",
            "public class GenericClosure[T] {",
            unrelated,
            "    public func Generic(value T) Action -> () -> {",
            "        let _ = Task.Delay(1)",
            "        GC.KeepAlive(value)",
            "    }",
            "}"
        })
        let output = Path.Combine(directory, "output")
        let _ = await FixtureTools.Run(RepoPaths.ResolveDotnetPath(), []string{
            "build", project, "-c", "Release", "-nr:false", "-o", output
        })
        using let assembly = ManagedAssembly(Path.Combine(output, "ClosureProbe.dll"))
        let codeUnit = if adjustment == 1 { 0xD800 } else { 0xFFFD }
        Assert.Contains(assembly.UserStrings(), text -> text.Length == 1 && int32(text[0]) == codeUnit)
        let generic = Assert.Single(assembly.Metadata.MethodDefinitions.Where(handle ->
            assembly.Metadata.GetString(assembly.Metadata.GetMethodDefinition(handle).Name) == "Generic"))
        let instructions = ILDecoder.Decode(assembly, assembly.Metadata.GetMethodDefinition(generic))!!.Instructions
        Assert.Contains(instructions, inst -> inst.OpCode == ILOpCode.Ldftn && inst.Token.Kind == HandleKind.MemberReference)
        let iteratorTypes = assembly.Metadata.TypeDefinitions.Select(handle ->
            assembly.Metadata.GetString(assembly.Metadata.GetTypeDefinition(handle).Name))
            .Where(name -> name.StartsWith("<Create>d__", StringComparison.Ordinal))
        let findings = AsyncDiscipline.CheckDiagnostics([]ManagedAssembly{assembly}, BlockingAllowlist.Empty())
        if !insertUnrelated {
            AssertUnresolvedIteratorOwnersHaveNoKey(assembly, directory, ClosureFindings(findings, "Create"))
        }
        return (findings, string.Join(",", iteratorTypes))
    }

    private func AssertUnresolvedIteratorOwnersHaveNoKey(
        assembly ManagedAssembly, directory string, resolved []AsyncDiagnostic
    ) {
        Assert.Equal(2, resolved.Length)
        let bytes = File.ReadAllBytes(Path.Combine(directory, "output", "ClosureProbe.dll"))
        let reader = assembly.Metadata
        let strings = assembly.Image.PEHeaders.MetadataStartOffset + reader.GetHeapMetadataOffset(HeapIndex.String)
        // Break factory discovery without changing the nested iterator or its delegate-creation IL.
        for handle in reader.MethodDefinitions {
            let method = reader.GetMethodDefinition(handle)
            if reader.GetString(method.Name) == "Create" {
                bytes[strings + MetadataTokens.GetHeapOffset(method.Name)] = uint8('X')
            }
        }
        let path = Path.Combine(directory, "unresolved.dll")
        File.WriteAllBytes(path, bytes)
        using let unresolved = ManagedAssembly(path)
        let findings = AsyncDiscipline.CheckDiagnostics([]ManagedAssembly{unresolved}, BlockingAllowlist.Empty())
        for original in resolved {
            let finding = Assert.Single(findings.Where(v -> v.Text == original.Text))
            Assert.Null(finding.Key)
            AssertStaleClosureSuppression(original.Key!!, finding)
        }
    }

    private func InsertionFixtureDiagnostics(diagnostics []AsyncDiagnostic) []AsyncDiagnostic {
        return diagnostics.Where(v -> v.Text.StartsWith("DiscardedTask:", StringComparison.Ordinal) &&
                (v.Text.Contains("|DropsConfiguredTask(", StringComparison.Ordinal) ||
                 v.Text.Contains("|AwaitsProxyOnly(", StringComparison.Ordinal))).ToArray()
    }

    private func TaskFactoryFindings(diagnostics []AsyncDiagnostic, method string) []AsyncDiagnostic {
        return diagnostics.Where(v -> v.Text.StartsWith("DiscardedTask:", StringComparison.Ordinal) &&
                v.Text.Contains("|$method(", StringComparison.Ordinal)).ToArray()
    }

    private func DelayArgumentSlot(assembly ManagedAssembly) int32 {
        let methods = assembly.Metadata.MethodDefinitions.Select(handle -> assembly.Metadata.GetMethodDefinition(handle))
        let method = Assert.Single(methods.Where(m -> assembly.Metadata.GetString(m.Name) == "RenumberedLocalTaskFactory"))
        let instructions = ILDecoder.Decode(assembly, method)!!.Instructions
        let names = UninstantiatedTypeNames(assembly)
        for i in 1 ... instructions.Length {
            let inst = instructions[i]
            if inst.IsCall && names.ResolveCallTarget(inst.Token)?.MethodName == "Delay" {
                Assert.True(instructions[i - 1].IsLocalLoad)
                return instructions[i - 1].LocalOrArgIndex
            }
        }
        throw InvalidOperationException("Missing Delay call in slot fixture.")
    }

    private func MethodToken(assembly ManagedAssembly, name string) int32 {
        let methods = assembly.Metadata.MethodDefinitions.Where(handle ->
            assembly.Metadata.GetString(assembly.Metadata.GetMethodDefinition(handle).Name) == name)
        return MetadataTokens.GetToken(EntityHandle(Assert.Single(methods)))
    }

    @Fact
    public func BlockingAndPollingAllowlistEntriesDistinguishArrayRanks() {
        using let assembly = fixture.Open("RethrowFixture")
        let rankTwo = "Int32[rank=2;sizes=;lower=0,0]"
        let allow = BlockingAllowlist.Parse([]string{
            "RethrowFixture|RethrowFixture|BlockRank($rankTwo, System.Threading.Tasks.Task):Void|System.Threading.Tasks.Task::Wait():Void|Fixture",
            "RethrowFixture|RethrowFixture|PollRank($rankTwo, System.Threading.CancellationToken):Void|System.Threading.CancellationToken::get_IsCancellationRequested():Boolean|Fixture"
        })
        let report = string.Join("\n", AsyncDiscipline.CheckAssembly(assembly, allow))
        Assert.DoesNotContain("StaleBlockingAllowlist:", report, StringComparison.Ordinal)
        Assert.DoesNotContain("|BlockRank($rankTwo", report, StringComparison.Ordinal)
        Assert.DoesNotContain("|PollRank($rankTwo", report, StringComparison.Ordinal)
        Assert.Contains("BlockingWait: RethrowFixture|RethrowFixture|BlockRank(Int32[rank=3;", report, StringComparison.Ordinal)
        Assert.Contains("PollingLoop: RethrowFixture|RethrowFixture|PollRank(Int32[rank=3;", report, StringComparison.Ordinal)
    }

    @Fact
    public func FailedTypeTestIsNotProofThatTheOriginalTaskWasNull() {
        using let assembly = fixture.Open("RethrowFixture")
        let report = string.Join("\n", AsyncDiscipline.CheckAssembly(assembly, BlockingAllowlist.Empty()))
        Assert.Contains("|LosesTaskOnFailedTypeTest():System.Threading.Tasks.Task discards System.Threading.Tasks.Task::Delay", report, StringComparison.Ordinal)
    }

    @Fact
    public func IndirectCallsTrackTheirReturnAndDoNotConsumeValuesBelowTheirArguments() {
        using let assembly = fixture.Open("RethrowFixture")
        let report = string.Join("\n", AsyncDiscipline.CheckAssembly(assembly, BlockingAllowlist.Empty()))
        Assert.Contains("|DiscardsIndirectResult():Void discards indirect::calli", report, StringComparison.Ordinal)
        Assert.Contains("|LosesTaskBelowIndirectArguments():System.Threading.Tasks.Task discards System.Threading.Tasks.Task::Delay", report, StringComparison.Ordinal)
        Assert.DoesNotContain("|ReturnsIndirectResult(", report, StringComparison.Ordinal)
    }

    @Fact
    public func OwnedHandleObservationDoesNotConsumeAndCompletionForwardsTheObligation() {
        using let assembly = fixture.Open()
        let diagnostics = AsyncDiscipline.CheckAssembly(assembly, BlockingAllowlist.Empty())
            .Where(item -> item.StartsWith("DiscardedTask:", StringComparison.Ordinal))
        let report = string.Join("\n", diagnostics)
        for method in []string{"ObservesVoidHandle", "ObservesResultHandle", "DiscardsVoidCompletion"} {
            Assert.Contains("|$method(Galaxy.Base.Concurrency.OwnedTaskScope)", report, StringComparison.Ordinal)
        }
        Assert.DoesNotContain("|ReturnsResultCompletion(", report, StringComparison.Ordinal)
    }

    @Fact
    public func OptionalWorkDoesNotExcuseAWorkFreeCancellationCycle() {
        using let assembly = fixture.Open("RethrowFixture")
        let report = string.Join("\n", AsyncDiscipline.CheckAssembly(assembly, BlockingAllowlist.Empty()))
        Assert.Contains("PollingLoop: RethrowFixture|RethrowFixture|CanSkipWorkWhilePolling(", report, StringComparison.Ordinal)
    }

    @Fact
    public func PollingCyclesTraverseFinallyBeforeTheirLeaveTarget() {
        using let assembly = fixture.Open("RethrowFixture")
        let report = string.Join("\n", AsyncDiscipline.CheckAssembly(assembly, BlockingAllowlist.Empty()))
        Assert.Contains("PollingLoop: RethrowFixture|RethrowFixture|PollsTaskInFinally(", report, StringComparison.Ordinal)
        Assert.DoesNotContain("|WorksInFinallyWhileCheckingCancellation(", report, StringComparison.Ordinal)
    }

    @Fact
    public func ConstructedGenericOwnersDoNotShareLockIdentity() {
        using let assembly = fixture.Open("RethrowFixture")
        let report = string.Join("\n", AsyncDiscipline.CheckAssembly(assembly, BlockingAllowlist.Empty()))
        Assert.Contains("|DifferentInstantiationDoesNotReleaseAsync():System.Threading.Tasks.Task holds Monitor", report, StringComparison.Ordinal)
        Assert.DoesNotContain("|MatchingInstantiationReleasesAsync(", report, StringComparison.Ordinal)
    }

    @Fact
    public func OnlyHeapFieldStoresTransferTaskOwnership() {
        using let assembly = fixture.Open("RethrowFixture")
        let report = string.Join("\n", AsyncDiscipline.CheckAssembly(assembly, BlockingAllowlist.Empty()))
        for method in []string{"DropsTaskStoredInLocalStruct", "DropsTaskStoredInArgumentStruct"} {
            let diagnostic = Assert.Single(report.Split('\n').Where(item -> item.Contains("|$method(", StringComparison.Ordinal)))
            Assert.Contains("discards System.Threading.Tasks.Task::Run", diagnostic, StringComparison.Ordinal)
        }
        Assert.DoesNotContain("|StoresTaskInHeapField(", report, StringComparison.Ordinal)
        Assert.DoesNotContain("|StoresTaskInGenericHeapField(", report, StringComparison.Ordinal)
    }

    @Fact
    public func ObjectAndBlockWritesInvalidateOldTaskProvenance() {
        using let directory = TestTempDirectory("task-slot-writes")
        let builder = PersistedAssemblyBuilder(AssemblyName("TaskSlotWrites"), typeof(Object).Assembly)
        let fixtureType = builder.DefineDynamicModule("TaskSlotWrites").DefineType("TaskSlotWrites", TypeAttributes.Public)
        EmitTaskSlotWrite(fixtureType, "DropsTaskOnCpobj", OpCodes.Cpobj)
        EmitTaskSlotWrite(fixtureType, "DropsTaskOnCpblk", OpCodes.Cpblk)
        EmitTaskSlotWrite(fixtureType, "DropsTaskOnInitblk", OpCodes.Initblk)
        EmitTaskSlotWrite(fixtureType, "ReturnsTaskCopiedByCpobj", OpCodes.Cpobj, true)
        let _ = fixtureType.CreateType()
        let path = Path.Combine(directory.Path, "TaskSlotWrites.dll")
        builder.Save(path)
        using let assembly = ManagedAssembly(path)
        let report = string.Join("\n", AsyncDiscipline.CheckAssembly(assembly, BlockingAllowlist.Empty()))
        for method in []string{"DropsTaskOnCpobj", "DropsTaskOnCpblk", "DropsTaskOnInitblk"} {
            let diagnostic = Assert.Single(report.Split('\n').Where(item -> item.Contains("|$method(", StringComparison.Ordinal)))
            Assert.Contains("System.Threading.Tasks.Task::Delay", diagnostic, StringComparison.Ordinal)
        }
        Assert.DoesNotContain("|ReturnsTaskCopiedByCpobj(", report, StringComparison.Ordinal)
    }

    private func EmitTaskSlotWrite(fixtureType TypeBuilder, name string, op OpCode, copyTask bool = false) {
        let method = fixtureType.DefineMethod(name, MethodAttributes.Public | MethodAttributes.Static, typeof(Task), Type.EmptyTypes)
        let il = method.GetILGenerator()
        let destination = il.DeclareLocal(typeof(Task))
        let source = il.DeclareLocal(typeof(Task))
        il.Emit(OpCodes.Ldc_I4_1)
        il.Emit(OpCodes.Call, typeof(Task).GetMethod("Delay", []Type{typeof(Int32)})!!)
        il.Emit(OpCodes.Stloc, if copyTask { source } else { destination })
        il.Emit(OpCodes.Ldloca, destination)
        if op == OpCodes.Initblk {
            il.Emit(OpCodes.Ldc_I4_0)
        } else {
            il.Emit(OpCodes.Ldloca, source)
        }
        if op == OpCodes.Cpobj {
            il.Emit(op, typeof(Task))
        } else {
            il.Emit(OpCodes.Ldc_I4, IntPtr.Size)
            il.Emit(op)
        }
        il.Emit(OpCodes.Ldloc, destination)
        il.Emit(OpCodes.Ret)
    }

    @Fact
    public func StartingATaskDoesNotTransferItsOwnership() {
        using let assembly = fixture.Open("RethrowFixture")
        let report = string.Join("\n", AsyncDiscipline.CheckAssembly(assembly, BlockingAllowlist.Empty()))
        for method in []string{"DropsStartedTask", "DropsSchedulerStartedTask"} {
            Assert.Contains("|$method():Void discards System.Threading.Tasks.Task::.ctor", report, StringComparison.Ordinal)
        }
        Assert.DoesNotContain("|ReturnsStartedTask(", report, StringComparison.Ordinal)
    }

    @Fact
    public func CancellationGettersDoNotCountAsWork() {
        using let assembly = fixture.Open("RethrowFixture")
        let report = string.Join("\n", AsyncDiscipline.CheckAssembly(assembly, BlockingAllowlist.Empty()))
        for method in []string{"PollingThroughTokenGetter", "PollingWithOnlyTokenGetters"} {
            Assert.Contains("PollingLoop: RethrowFixture|RethrowFixture|$method(", report, StringComparison.Ordinal)
        }
        Assert.DoesNotContain("|PollingThroughTokenGetterWithWork(", report, StringComparison.Ordinal)
    }

    @Fact
    public func AlternateComparisonEntryDoesNotProveTaskWasNull() {
        using let directory = TestTempDirectory("task-null-comparison")
        let builder = PersistedAssemblyBuilder(AssemblyName("NullComparison"), typeof(Object).Assembly)
        let fixtureType = builder.DefineDynamicModule("NullComparison").DefineType("NullComparison", TypeAttributes.Public)
        let method = fixtureType.DefineMethod("DropsTaskAfterAlternateComparison", MethodAttributes.Public | MethodAttributes.Static,
            typeof(Task), []Type{typeof(Boolean), typeof(Task)})
        let il = method.GetILGenerator()
        let pending = il.DeclareLocal(typeof(Task))
        let loadNull = il.DefineLabel()
        let compare = il.DefineLabel()
        let returnTask = il.DefineLabel()
        il.Emit(OpCodes.Ldc_I4_1)
        il.Emit(OpCodes.Call, typeof(Task).GetMethod("Delay", []Type{typeof(Int32)})!!)
        il.Emit(OpCodes.Stloc, pending)
        il.Emit(OpCodes.Ldloc, pending)
        il.Emit(OpCodes.Ldarg_0)
        il.Emit(OpCodes.Brfalse, loadNull)
        il.Emit(OpCodes.Ldarg_1)
        il.Emit(OpCodes.Br, compare)
        il.MarkLabel(loadNull)
        il.Emit(OpCodes.Ldnull)
        il.MarkLabel(compare)
        il.Emit(OpCodes.Ceq)
        il.Emit(OpCodes.Brfalse, returnTask)
        il.Emit(OpCodes.Ldnull)
        il.Emit(OpCodes.Ret)
        il.MarkLabel(returnTask)
        il.Emit(OpCodes.Ldloc, pending)
        il.Emit(OpCodes.Ret)
        let _ = fixtureType.CreateType()
        let path = Path.Combine(directory.Path, "NullComparison.dll")
        builder.Save(path)
        using let assembly = ManagedAssembly(path)
        let report = string.Join("\n", AsyncDiscipline.CheckAssembly(assembly, BlockingAllowlist.Empty()))
        Assert.Contains("|DropsTaskAfterAlternateComparison(Boolean, System.Threading.Tasks.Task):System.Threading.Tasks.Task discards System.Threading.Tasks.Task::Delay", report, StringComparison.Ordinal)
    }

    @Fact
    public func InPlaceValueTaskConstructorsPreserveAndOverwriteTaskOwnership() {
        using let directory = TestTempDirectory("in-place-value-task")
        let builder = PersistedAssemblyBuilder(AssemblyName("InPlaceValueTask"), typeof(Object).Assembly)
        let fixtureType = builder.DefineDynamicModule("InPlaceValueTask").DefineType("InPlaceValueTask", TypeAttributes.Public)
        let delay = typeof(Task).GetMethod("Delay", []Type{typeof(Int32)})!!
        let result = typeof(Task).GetMethod("FromResult")!!.MakeGenericMethod([]Type{typeof(Int32)})
        EmitInPlaceValueTask(fixtureType, "DropsInPlaceValueTask", typeof(ValueTask), typeof(Task), delay, false)
        EmitInPlaceValueTask(fixtureType, "OverwritesInPlaceValueTask", typeof(ValueTask[int32]), typeof(Task[int32]), result, true)
        let _ = fixtureType.CreateType()
        let path = Path.Combine(directory.Path, "InPlaceValueTask.dll")
        builder.Save(path)
        using let assembly = ManagedAssembly(path)
        let report = AsyncDiscipline.CheckAssembly(assembly, BlockingAllowlist.Empty())
        let discarded = Assert.Single(report.Where(item -> item.Contains("|DropsInPlaceValueTask(", StringComparison.Ordinal)))
        Assert.Contains("discards System.Threading.Tasks.Task::Delay", discarded, StringComparison.Ordinal)
        let overwritten = Assert.Single(report.Where(item -> item.Contains("|OverwritesInPlaceValueTask(", StringComparison.Ordinal)))
        Assert.Contains("overwrites unconsumed System.Threading.Tasks.Task::FromResult", overwritten, StringComparison.Ordinal)
    }

    private func EmitInPlaceValueTask(
        fixtureType TypeBuilder, name string, valueType Type, taskType Type, createTask MethodInfo, overwrite bool
    ) {
        let result = if overwrite { taskType } else { typeof(Void) }
        let method = fixtureType.DefineMethod(name, MethodAttributes.Public | MethodAttributes.Static, result, Type.EmptyTypes)
        let il = method.GetILGenerator()
        let local = il.DeclareLocal(valueType)
        let ctor = valueType.GetConstructor([]Type{taskType})!!
        let count = if overwrite { 2 } else { 1 }
        for _ in 0 ... count {
            il.Emit(OpCodes.Ldloca, local)
            il.Emit(OpCodes.Ldc_I4_1)
            il.Emit(OpCodes.Call, createTask)
            il.Emit(OpCodes.Call, ctor)
        }
        if overwrite {
            il.Emit(OpCodes.Ldloca, local)
            il.Emit(OpCodes.Call, valueType.GetMethod("AsTask")!!)
        }
        il.Emit(OpCodes.Ret)
    }

    @Fact
    public func PreparingAnAwaitDoesNotCountAsPollingWork() {
        using let assembly = fixture.Open("RethrowFixture")
        let report = string.Join("\n", AsyncDiscipline.CheckAssembly(assembly, BlockingAllowlist.Empty()))
        for method in []string{"PollsWhileGettingTaskAwaiter", "PollsWhileConfiguringValueTask", "PollsWhileGettingConfiguredAwaiter"} {
            Assert.Contains("PollingLoop: RethrowFixture|RethrowFixture|$method(", report, StringComparison.Ordinal)
        }
    }

    @Fact
    public func ThrowIfCancellationRequestedIsNotPollingWork() {
        using let assembly = fixture.Open("RethrowFixture")
        let report = string.Join("\n", AsyncDiscipline.CheckAssembly(assembly, BlockingAllowlist.Empty()))
        for method in []string{"PollsWhileThrowingOnCancellation", "PollsByThrowingOnCancellation"} {
            Assert.Contains("PollingLoop: RethrowFixture|RethrowFixture|$method(", report, StringComparison.Ordinal)
        }
    }

    @Fact
    public func MutatedOrEscapedLockScopeCannotProveRelease() {
        using let assembly = fixture.Open("RethrowFixture")
        let report = string.Join("\n", AsyncDiscipline.CheckAssembly(assembly, BlockingAllowlist.Empty()))
        Assert.Contains("|ResetLockScopeDoesNotReleaseAsync():System.Threading.Tasks.Task holds System.Threading.Lock", report, StringComparison.Ordinal)
        Assert.Contains("|OverwrittenLockScopeDoesNotReleaseAsync(Boolean):System.Threading.Tasks.Task holds System.Threading.Lock", report, StringComparison.Ordinal)
        Assert.Contains("|EscapedLockScopeDoesNotReleaseAsync():System.Threading.Tasks.Task holds System.Threading.Lock", report, StringComparison.Ordinal)
        Assert.DoesNotContain("|UnmodifiedLockScopeReleasesAsync(", report, StringComparison.Ordinal)
    }

    @Fact
    public func RefOrOutArgumentsDoNotConsumeTheOldSlotValue() {
        using let assembly = fixture.Open("RethrowFixture")
        let report = string.Join("\n", AsyncDiscipline.CheckAssembly(assembly, BlockingAllowlist.Empty()))
        for method in []string{"OverwritesTaskWithOutArgument", "OverwritesArgumentSlotWithOutArgument", "OverwritesTaskBeforeThrowing"} {
            let diagnostic = Assert.Single(report.Split('\n').Where(item -> item.Contains("|$method(", StringComparison.Ordinal)))
            Assert.Contains("discards System.Threading.Tasks.Task::Run", diagnostic, StringComparison.Ordinal)
        }
        Assert.DoesNotContain("|ReturnsTaskAliasedBeforeOutWrite(", report, StringComparison.Ordinal)
    }

    @Fact
    public func WritingATaskToAnArgumentSlotIsNotAHandoff() {
        using let assembly = fixture.Open("RethrowFixture")
        let report = string.Join("\n", AsyncDiscipline.CheckAssembly(assembly, BlockingAllowlist.Empty()))
        Assert.Contains("|DropsTaskStoredInArgument(System.Threading.Tasks.Task, Boolean):Boolean discards", report, StringComparison.Ordinal)
        Assert.DoesNotContain("|ReturnsTaskStoredInArgument(", report, StringComparison.Ordinal)
    }

    @Fact
    public func LocalIndirectStoresRetainOwnershipButStaticStoresEscape() {
        using let assembly = fixture.Open("RethrowFixture")
        let report = string.Join("\n", AsyncDiscipline.CheckAssembly(assembly, BlockingAllowlist.Empty()))
        Assert.Contains("|DropsTaskStoredThroughLocalAlias(Boolean):Boolean discards", report, StringComparison.Ordinal)
        Assert.DoesNotContain("|ReturnsTaskStoredThroughLocalAlias(", report, StringComparison.Ordinal)
        Assert.DoesNotContain("|StoresThroughStaticAddress(", report, StringComparison.Ordinal)
    }

    @Fact
    public func InitobjOverwritesTheTrackedValueTask() {
        using let assembly = fixture.Open("RethrowFixture")
        let report = AsyncDiscipline.CheckAssembly(assembly, BlockingAllowlist.Empty())
        let diagnostic = Assert.Single(report.Where(item -> item.Contains("|DropsValueTaskWhenReset(", StringComparison.Ordinal)))
        Assert.Contains("overwrites unconsumed RethrowFixture::ProduceValueTask", diagnostic, StringComparison.Ordinal)
    }

    @Fact
    public func PollingGateDoesNotAssumeExceptionFiltersAccept() {
        using let assembly = fixture.Open("RethrowFixture")
        let report = string.Join("\n", AsyncDiscipline.CheckAssembly(assembly, BlockingAllowlist.Empty()))
        Assert.Contains("PollingLoop: RethrowFixture|RethrowFixture|PollingInRejectedFilter(", report, StringComparison.Ordinal)
        Assert.Contains("cannot prove absence of polling after exception filter rejection", report, StringComparison.Ordinal)
    }

    @Fact
    public func AtomicReadsDoNotExcuseCancellationPolling() {
        using let assembly = fixture.Open("RethrowFixture")
        let report = string.Join("\n", AsyncDiscipline.CheckAssembly(assembly, BlockingAllowlist.Empty()))
        Assert.Contains("PollingLoop: RethrowFixture|RethrowFixture|PollingWithOnlyInterlockedRead(", report, StringComparison.Ordinal)
        Assert.Contains("PollingLoop: RethrowFixture|RethrowFixture|PollingWithOnlyVolatileRead(", report, StringComparison.Ordinal)
        Assert.DoesNotContain("|PollingWithInterlockedWrite(", report, StringComparison.Ordinal)
    }

    @Fact
    public func ExplicitAwaitersAndAsyncVoidDoNotInheritCompilerExemptions() {
        using let assembly = fixture.Open()
        let report = string.Join("\n", AsyncDiscipline.CheckAssembly(assembly, BlockingAllowlist.Empty()))

        Assert.Contains("AsyncVoid: AsyncViolations|Fixture.Async.AsyncViolationsFixture|ExplicitAsyncVoid():Void", report, StringComparison.Ordinal)
        Assert.Contains("|FailedReadinessThenGetResultAsync(System.Threading.Tasks.Task):System.Threading.Tasks.Task calls System.Runtime.CompilerServices.TaskAwaiter::GetResult", report, StringComparison.Ordinal)
        Assert.Contains("|PollAwaiterAfterAwaitAsync(System.Threading.Tasks.Task):System.Threading.Tasks.Task polls System.Runtime.CompilerServices.TaskAwaiter::get_IsCompleted", report, StringComparison.Ordinal)
        Assert.DoesNotContain("|ReturnAwaitWithUsingAsync(", report, StringComparison.Ordinal)
    }

    @Fact
    public func TaskConsumptionMustHoldOnEveryPathAcrossSuspension() {
        using let assembly = fixture.Open()
        let discarded = AsyncDiscipline.CheckAssembly(assembly, BlockingAllowlist.Empty())
            .Where(v -> v.StartsWith("DiscardedTask:", StringComparison.Ordinal)).ToArray()
        let report = string.Join("\n", discarded)

        Assert.Contains("|ConditionalTaskLossAsync(Boolean):System.Threading.Tasks.Task discards System.Threading.Tasks.Task::Run", report, StringComparison.Ordinal)
        Assert.Contains("|TaskLostOnCatchExit(System.Action):System.Threading.Tasks.Task discards System.Threading.Tasks.Task::Run", report, StringComparison.Ordinal)
        Assert.DoesNotContain("|AllBranchesConsumeAsync(", report, StringComparison.Ordinal)
    }

    @Fact
    public func LockReleaseRequiresSuccessfulAcquisitionAndMatchingReceiver() {
        using let assembly = fixture.Open()
        let locks = AsyncDiscipline.CheckAssembly(assembly, BlockingAllowlist.Empty())
            .Where(v -> v.StartsWith("SyncLockAcrossAwait:", StringComparison.Ordinal)).ToArray()
        let report = string.Join("\n", locks)

        Assert.Contains("|DifferentReceiverDoesNotReleaseAsync():System.Threading.Tasks.Task holds Monitor", report, StringComparison.Ordinal)
        Assert.Contains("|MutatedLockTakenDoesNotProveReleaseAsync():System.Threading.Tasks.Task holds Monitor", report, StringComparison.Ordinal)
        Assert.DoesNotContain("|EnterMayFailBeforeFinallyAsync(", report, StringComparison.Ordinal)
        Assert.DoesNotContain("|RefEnterMayFailBeforeFinallyAsync(", report, StringComparison.Ordinal)
    }

    @Fact
    public func DiscardedSpawnCallsAreReportedWithoutFlaggingRetainedOrAwaitedSpawns() {
        using let assembly = fixture.Open()
        let violations = AsyncDiscipline.CheckAssembly(assembly, BlockingAllowlist.Empty())
        let discarded = violations.Where(v -> v.StartsWith("DiscardedTask:", StringComparison.Ordinal)).ToArray()
        let report = string.Join("\n", discarded)

        Assert.Contains("AsyncViolations|Fixture.Async.AsyncViolationsFixture|DiscardTaskRun():Void discards System.Threading.Tasks.Task::Run", report, StringComparison.Ordinal)
        Assert.Contains("AsyncViolations|Fixture.Async.AsyncViolationsFixture|DiscardGenericTaskRun():Void discards System.Threading.Tasks.Task::Run", report, StringComparison.Ordinal)
        Assert.Contains("AsyncViolations|Fixture.Async.AsyncViolationsFixture|DiscardTaskFactoryStartNew():Void discards System.Threading.Tasks.TaskFactory::StartNew", report, StringComparison.Ordinal)
        Assert.Contains("AsyncViolations|Fixture.Async.AsyncViolationsFixture|DiscardOwnedTaskSpawn(Galaxy.Base.Concurrency.OwnedTaskScope):Void discards Galaxy.Base.Concurrency.OwnedTaskScope::Spawn", report, StringComparison.Ordinal)
        Assert.Contains("AsyncViolations|Fixture.Async.AsyncViolationsFixture|DiscardGenericOwnedTaskSpawn(Galaxy.Base.Concurrency.OwnedTaskScope):Void discards Galaxy.Base.Concurrency.OwnedTaskScope::Spawn", report, StringComparison.Ordinal)
        Assert.Contains("AsyncViolations|Fixture.Async.AsyncViolationsFixture|DiscardValueTaskMethod():Void discards Fixture.Async.AsyncViolationsFixture::ProduceValueTaskAsync", report, StringComparison.Ordinal)

        // Issue #10: concrete generic return resolution (`Func<Task>`, `InvokeGeneric<Task>`) & `newobj ValueTask(task)`.
        Assert.Contains("AsyncViolations|Fixture.Async.AsyncViolationsFixture|DiscardFuncTaskInvoke(System.Func`1<System.Threading.Tasks.Task>):Void discards System.Func`1::Invoke", report, StringComparison.Ordinal)
        Assert.Contains("AsyncViolations|Fixture.Async.AsyncViolationsFixture|DiscardGenericInvokeTask(System.Func`1<System.Threading.Tasks.Task>):Void discards Fixture.Async.AsyncViolationsFixture::InvokeGeneric", report, StringComparison.Ordinal)
        Assert.Contains("AsyncViolations|Fixture.Async.AsyncViolationsFixture|DiscardNewValueTask(System.Threading.Tasks.Task):Void discards System.Threading.Tasks.ValueTask::.ctor", report, StringComparison.Ordinal)

        // Issue #6: fire-and-forget spawns inside async methods (hoisted state-machine fields) & overwritten locals.
        Assert.Contains("AsyncViolations|Fixture.Async.AsyncViolationsFixture|AsyncDiscardTaskRunAsync():System.Threading.Tasks.Task ", report, StringComparison.Ordinal)
        Assert.Contains("System.Threading.Tasks.Task::Run", report, StringComparison.Ordinal)
        Assert.Contains("AsyncViolations|Fixture.Async.AsyncViolationsFixture|AsyncDiscardOwnedTaskSpawnAsync(Galaxy.Base.Concurrency.OwnedTaskScope):System.Threading.Tasks.Task ", report, StringComparison.Ordinal)
        Assert.Contains("AsyncViolations|Fixture.Async.AsyncViolationsFixture|OverwriteLocalTaskBeforeConsumptionAsync():System.Threading.Tasks.Task overwrites unconsumed System.Threading.Tasks.Task::Run", report, StringComparison.Ordinal)
        Assert.Contains("AsyncViolations|Fixture.Async.AsyncViolationsFixture|OverwriteHoistedTaskAcrossAwaitAsync():System.Threading.Tasks.Task overwrites unconsumed System.Threading.Tasks.Task::Run", report, StringComparison.Ordinal)

        Assert.DoesNotContain("AwaitedTaskRunAsync", report, StringComparison.Ordinal)
        Assert.DoesNotContain("ConsumeThenOverwriteLocalTaskAsync", report, StringComparison.Ordinal)
        Assert.DoesNotContain("ReturnedOwnedTaskSpawn", report, StringComparison.Ordinal)
    }

    @Fact
    public func BlockingWaitsAreReportedUnlessExactSignatureAndCallTargetAreAllowlisted() {
        using let assembly = fixture.Open()
        let withoutAllowlist = AsyncDiscipline.CheckAssembly(assembly, BlockingAllowlist.Empty())
            .Where(v -> v.StartsWith("BlockingWait:", StringComparison.Ordinal))
            .ToArray()
        let report = string.Join("\n", withoutAllowlist)

        Assert.Contains("AsyncViolations|Fixture.Async.AsyncViolationsFixture|CallTaskWait(System.Threading.Tasks.Task):Void calls System.Threading.Tasks.Task::Wait():Void", report, StringComparison.Ordinal)
        Assert.Contains("AsyncViolations|Fixture.Async.AsyncViolationsFixture|CallTaskWaitAll(System.Threading.Tasks.Task):Void calls System.Threading.Tasks.Task::WaitAll(System.Threading.Tasks.Task[]):Void", report, StringComparison.Ordinal)
        Assert.Contains("AsyncViolations|Fixture.Async.AsyncViolationsFixture|CallTaskWaitAny(System.Threading.Tasks.Task):Void calls System.Threading.Tasks.Task::WaitAny(System.Threading.Tasks.Task[]):Int32", report, StringComparison.Ordinal)
        Assert.Contains("AsyncViolations|Fixture.Async.AsyncViolationsFixture|CallTaskResult(System.Threading.Tasks.Task`1<Int32>):Int32 calls System.Threading.Tasks.Task`1::get_Result():Int32", report, StringComparison.Ordinal)
        Assert.Contains("AsyncViolations|Fixture.Async.AsyncViolationsFixture|CallTaskAwaiterGetResult(System.Threading.Tasks.Task):Void calls System.Runtime.CompilerServices.TaskAwaiter::GetResult():Void", report, StringComparison.Ordinal)
        Assert.Contains("AsyncViolations|Fixture.Async.AsyncViolationsFixture|CallValueTaskAwaiterGetResult(System.Threading.Tasks.ValueTask):Void calls System.Runtime.CompilerServices.ValueTaskAwaiter::GetResult():Void", report, StringComparison.Ordinal)
        Assert.Contains("AsyncViolations|Fixture.Async.AsyncViolationsFixture|CallThreadSleep():Void calls System.Threading.Thread::Sleep(Int32):Void", report, StringComparison.Ordinal)
        Assert.Contains("AsyncViolations|Fixture.Async.AsyncViolationsFixture|CallTaskAwaiterGetResultInsideAsync(System.Threading.Tasks.Task):System.Threading.Tasks.Task calls System.Runtime.CompilerServices.TaskAwaiter::GetResult():Void", report, StringComparison.Ordinal)
        Assert.Contains("AsyncViolations|Fixture.Async.AsyncViolationsFixture|CallTaskAwaiterGetResultAfterSameTypeAwaitAsync(System.Threading.Tasks.Task):System.Threading.Tasks.Task calls System.Runtime.CompilerServices.TaskAwaiter::GetResult():Void", report, StringComparison.Ordinal)
        // Issue #9: explicit blocking awaiter inside catch handler or hoisted across await must be reported.
        Assert.Contains("AsyncViolations|Fixture.Async.AsyncViolationsFixture|CallTaskAwaiterGetResultInsideCatchAsync(System.Threading.Tasks.Task):System.Threading.Tasks.Task calls System.Runtime.CompilerServices.TaskAwaiter::GetResult():Void", report, StringComparison.Ordinal)
        Assert.Contains("AsyncViolations|Fixture.Async.AsyncViolationsFixture|CallHoistedAwaiterGetResultAcrossAwaitAsync(System.Threading.Tasks.Task):System.Threading.Tasks.Task calls System.Runtime.CompilerServices.TaskAwaiter::GetResult():Void", report, StringComparison.Ordinal)

        // Legitimate compiler-generated await resumes must never be flagged as blocking waits.
        Assert.DoesNotContain("LegitimateAwaitsAsync", report, StringComparison.Ordinal)
        Assert.DoesNotContain("AwaitedTaskRunAsync", report, StringComparison.Ordinal)

        // Issue #11: allowlisting ONE overload & ONE call target must NEVER exempt a sibling overload
        // or a second blocking call inside the same method.
        let allowlist = BlockingAllowlist.Parse([]string{
            "AsyncViolations|Fixture.Async.AsyncViolationsFixture|OverloadedWait(System.Threading.Tasks.Task, System.TimeSpan):Boolean|System.Threading.Tasks.Task::Wait(System.TimeSpan):Boolean|Bounded fixture overload",
            "AsyncViolations|Fixture.Async.AsyncViolationsFixture|TwoBlockingCallsInOneMethod(System.Threading.Tasks.Task):Void|System.Threading.Tasks.Task::Wait(System.TimeSpan):Boolean|Bounded wait only",
            "AsyncViolations|Fixture.Async.AsyncViolationsFixture|CallThreadSleep():Void|System.Threading.Thread::Sleep(Int32):Void|Fixture allowlist test"
        })
        Assert.Empty(allowlist.FormatErrors)

        let withAllowlist = AsyncDiscipline.CheckAssembly(assembly, allowlist)
        let allowedReport = string.Join("\n", withAllowlist)

        // Allowlisted sites pass without stale warnings.
        Assert.DoesNotContain("BlockingWait: AsyncViolations|Fixture.Async.AsyncViolationsFixture|OverloadedWait(System.Threading.Tasks.Task, System.TimeSpan):Boolean ", allowedReport, StringComparison.Ordinal)
        Assert.DoesNotContain("BlockingWait: AsyncViolations|Fixture.Async.AsyncViolationsFixture|TwoBlockingCallsInOneMethod(System.Threading.Tasks.Task):Void calls System.Threading.Tasks.Task::Wait(System.TimeSpan):Boolean", allowedReport, StringComparison.Ordinal)
        Assert.DoesNotContain("BlockingWait: AsyncViolations|Fixture.Async.AsyncViolationsFixture|CallThreadSleep():Void ", allowedReport, StringComparison.Ordinal)
        Assert.DoesNotContain("StaleBlockingAllowlist:", allowedReport, StringComparison.Ordinal)

        // Sibling overload (unbounded Task.Wait()) and second call (Thread.Sleep) in the same method MUST remain flagged!
        Assert.Contains("BlockingWait: AsyncViolations|Fixture.Async.AsyncViolationsFixture|OverloadedWait(System.Threading.Tasks.Task):Void calls System.Threading.Tasks.Task::Wait():Void", allowedReport, StringComparison.Ordinal)
        Assert.Contains("BlockingWait: AsyncViolations|Fixture.Async.AsyncViolationsFixture|TwoBlockingCallsInOneMethod(System.Threading.Tasks.Task):Void calls System.Threading.Thread::Sleep(Int32):Void", allowedReport, StringComparison.Ordinal)
    }

    @Fact
    public func PollingLoopsAreReportedUnlessAllowlistedWithoutFlaggingNormalLoops() {
        // Issue #7: polling loops (`while !task.IsCompleted`, `Thread.SpinWait`, tight cancellation spin) fail unless allowlisted.
        using let assembly = fixture.Open()
        let polling = AsyncDiscipline.CheckAssembly(assembly, BlockingAllowlist.Empty())
            .Where(v -> v.StartsWith("PollingLoop:", StringComparison.Ordinal))
            .ToArray()
        let report = string.Join("\n", polling)

        Assert.Contains("AsyncViolations|Fixture.Async.AsyncViolationsFixture|PollTaskIsCompletedLoop(System.Threading.Tasks.Task):Void polls System.Threading.Tasks.Task::get_IsCompleted():Boolean", report, StringComparison.Ordinal)
        Assert.Contains("AsyncViolations|Fixture.Async.AsyncViolationsFixture|PollWithThreadSpinWaitLoop():Void polls System.Threading.Thread::SpinWait(Int32):Void", report, StringComparison.Ordinal)
        Assert.Contains("AsyncViolations|Fixture.Async.AsyncViolationsFixture|PollCancellationTokenSpinLoop(System.Threading.CancellationToken):Void polls System.Threading.CancellationToken::get_IsCancellationRequested():Boolean", report, StringComparison.Ordinal)

        Assert.DoesNotContain("AsyncLoopAwaitingTasksAsync", report, StringComparison.Ordinal)
        Assert.DoesNotContain("SingleTaskIsCompletedCheck", report, StringComparison.Ordinal)

        // Explicitly allowlisting one polling loop exempts only that exact site.
        let allowlist = BlockingAllowlist.Parse([]string{
            "AsyncViolations|Fixture.Async.AsyncViolationsFixture|PollWithThreadSpinWaitLoop():Void|System.Threading.Thread::SpinWait(Int32):Void|Fixture spin-loop allowlist test"
        })
        Assert.Empty(allowlist.FormatErrors)
        let afterAllow = string.Join("\n", AsyncDiscipline.CheckAssembly(assembly, allowlist))
        Assert.DoesNotContain("PollingLoop: AsyncViolations|Fixture.Async.AsyncViolationsFixture|PollWithThreadSpinWaitLoop():Void ", afterAllow, StringComparison.Ordinal)
        Assert.Contains("PollingLoop: AsyncViolations|Fixture.Async.AsyncViolationsFixture|PollTaskIsCompletedLoop(System.Threading.Tasks.Task):Void ", afterAllow, StringComparison.Ordinal)
        Assert.DoesNotContain("StaleBlockingAllowlist:", afterAllow, StringComparison.Ordinal)
    }

    @Fact
    public func AllowlistRejectsMissingFieldsMissingSignaturesDuplicatesAndStaleEntries() {
        let invalid = BlockingAllowlist.Parse([]string{
            "AsyncViolations|Fixture.Async.AsyncViolationsFixture|CallThreadSleep():Void|System.Threading.Thread::Sleep(Int32):Void|",
            "AsyncViolations|Fixture.Async.AsyncViolationsFixture|CallThreadSleep|System.Threading.Thread::Sleep(Int32):Void|Missing method signature",
            "AsyncViolations|Fixture.Async.AsyncViolationsFixture|CallThreadSleep():Void|System.Threading.Thread::Sleep|Missing target signature",
            "AsyncViolations|Fixture.Async.AsyncViolationsFixture|CallTaskWait(System.Threading.Tasks.Task):Void|System.Threading.Tasks.Task::Wait():Void|Valid rationale",
            "AsyncViolations|Fixture.Async.AsyncViolationsFixture|CallTaskWait(System.Threading.Tasks.Task):Void|System.Threading.Tasks.Task::Wait():Void|Duplicate entry"
        })
        Assert.Equal(4, invalid.FormatErrors.Length)

        using let assembly = fixture.Open()
        let staleList = BlockingAllowlist.Parse([]string{
            "AsyncViolations|Fixture.Async.AsyncViolationsFixture|NonExistentMethod():Void|System.Threading.Thread::Sleep(Int32):Void|No longer needed"
        })
        Assert.Empty(staleList.FormatErrors)
        let violations = AsyncDiscipline.CheckAssembly(assembly, staleList)
        Assert.Contains("StaleBlockingAllowlist: AsyncViolations|Fixture.Async.AsyncViolationsFixture|NonExistentMethod():Void|System.Threading.Thread::Sleep(Int32):Void", violations)
    }

    @Fact
    public func SyncLocksHeldAcrossAwaitAreReportedWhileReleasedLocksPass() {
        using let assembly = fixture.Open()
        let violations = AsyncDiscipline.CheckAssembly(assembly, BlockingAllowlist.Empty())
            .Where(v -> v.StartsWith("SyncLockAcrossAwait:", StringComparison.Ordinal))
            .ToArray()
        let report = string.Join("\n", violations)

        Assert.Contains("AsyncViolations|Fixture.Async.AsyncViolationsFixture|MonitorEnterAcrossAwaitAsync():System.Threading.Tasks.Task holds Monitor across await suspension", report, StringComparison.Ordinal)
        Assert.Contains("AsyncViolations|Fixture.Async.AsyncViolationsFixture|MonitorTryEnterAcrossAwaitAsync():System.Threading.Tasks.Task holds Monitor across await suspension", report, StringComparison.Ordinal)
        Assert.Contains("AsyncViolations|Fixture.Async.AsyncViolationsFixture|MonitorTryEnterRefBoolAcrossAwaitAsync():System.Threading.Tasks.Task holds Monitor across await suspension", report, StringComparison.Ordinal)
        Assert.Contains("AsyncViolations|Fixture.Async.AsyncViolationsFixture|ReaderWriterReadAcrossAwaitAsync():System.Threading.Tasks.Task holds ReaderWriterLockSlim(Read) across await suspension", report, StringComparison.Ordinal)
        Assert.Contains("AsyncViolations|Fixture.Async.AsyncViolationsFixture|ReaderWriterWriteAcrossAwaitAsync():System.Threading.Tasks.Task holds ReaderWriterLockSlim(Write) across await suspension", report, StringComparison.Ordinal)
        Assert.Contains("AsyncViolations|Fixture.Async.AsyncViolationsFixture|SpinLockAcrossAwaitAsync():System.Threading.Tasks.Task holds SpinLock across await suspension", report, StringComparison.Ordinal)
        // Issue #8: conditional finally release, lock acquire in finally, and 5 nested enters + 4 exits.
        Assert.Contains("AsyncViolations|Fixture.Async.AsyncViolationsFixture|ConditionalExitInFinallyAcrossAwaitAsync(Boolean):System.Threading.Tasks.Task holds Monitor across await suspension", report, StringComparison.Ordinal)
        Assert.Contains("AsyncViolations|Fixture.Async.AsyncViolationsFixture|AcquireInFinallyAcrossAwaitAsync():System.Threading.Tasks.Task holds Monitor across await suspension", report, StringComparison.Ordinal)
        Assert.Contains("AsyncViolations|Fixture.Async.AsyncViolationsFixture|FiveNestedEntersFourExitsAcrossAwaitAsync():System.Threading.Tasks.Task holds Monitor across await suspension", report, StringComparison.Ordinal)
        Assert.Contains("AsyncViolations|Fixture.Async.AsyncViolationsFixture|EighteenNestedEntersSeventeenExitsAcrossAwaitAsync():System.Threading.Tasks.Task holds Monitor across await suspension", report, StringComparison.Ordinal)

        // Locks released before await must NOT produce false positives.
        Assert.DoesNotContain("LockBeforeAndAfterAwaitAsync", report, StringComparison.Ordinal)
        Assert.DoesNotContain("ManualMonitorReleasedBeforeAwaitAsync", report, StringComparison.Ordinal)
        Assert.DoesNotContain("TryEnterReleasedBeforeAwaitAsync", report, StringComparison.Ordinal)
        Assert.DoesNotContain("ReaderWriterReleasedBeforeAwaitAsync", report, StringComparison.Ordinal)
        Assert.DoesNotContain("TryEnterRefBoolReleasedBeforeAwaitAsync", report, StringComparison.Ordinal)
        Assert.DoesNotContain("SpinLockReleasedBeforeAwaitAsync", report, StringComparison.Ordinal)
    }

    @Fact
    public async func FlowOwnedP9GuardsCanBeHeldAcrossAwait() Task {
        await HoldP9GuardsAcrossAwaitAsync()
        using let assembly = ManagedAssembly(typeof(AsyncDisciplineTests).Assembly.Location)
        let violations = AsyncDiscipline.CheckAsyncMethod(assembly, typeof(AsyncDisciplineTests).FullName!!,
            nameof(HoldP9GuardsAcrossAwaitAsync))
            .Where(v -> v.StartsWith("SyncLockAcrossAwait:", StringComparison.Ordinal))
        Assert.DoesNotContain(violations, v -> v.Contains("HoldP9GuardsAcrossAwaitAsync", StringComparison.Ordinal))
    }

    private async func HoldP9GuardsAcrossAwaitAsync() Task {
        using let owner = LockOwnerScope.Enter()
        let rw = RecursiveReadWriteLock()
        using let asyncRead = await rw.AcquireReadAsync()
        using let tryRead = rw.TryAcquireRead()!!
        await Task.Yield()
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
