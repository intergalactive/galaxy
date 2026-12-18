package Galaxy.Architecture.Tests

import Galaxy.Architecture.Metadata
import System
import System.IO
import System.Linq
import System.Reflection.Metadata
import Xunit

public class OwnedTaskSpawnTests {
    @Fact
    public func BothSpawnOverloadsAllocateBeforeReservingAndOnlyRollBackStart() {
        using let assembly = ManagedAssembly(Path.Combine(AppContext.BaseDirectory, "Galaxy.Base.dll"))
        let reader = assembly.Metadata
        let names = UninstantiatedTypeNames(assembly)
        let scopeType = Assert.Single(reader.TypeDefinitions.Select(handle -> reader.GetTypeDefinition(handle))
            .Where(definition -> assembly.TypeName(definition) == "Galaxy.Base.Concurrency.OwnedTaskScope"))
        let overloads = scopeType.GetMethods().Select(handle -> reader.GetMethodDefinition(handle))
            .Where(method -> reader.GetString(method.Name) == "Spawn" && method.GetParameters().Count == 2).ToArray()
        Assert.Equal(2, overloads.Length)

        for method in overloads {
            let body = ILDecoder.Decode(assembly, method)!!
            let reserve = FindCall(body, names, "Galaxy.Base.Concurrency.OwnedTaskScope", "ReserveSpawnSlot")
            let release = FindCall(body, names, "Galaxy.Base.Concurrency.OwnedTaskScope", "ReleaseSpawnSlot")
            let abandon = FindCall(body, names, "Galaxy.Base.Concurrency.OwnedTaskScope+SpawnClaim", "TryAbandon")
            let start = FindCall(body, names, "System.Threading.Tasks.Task", "Start")
            Assert.Equal("(System.Threading.Tasks.TaskScheduler):Void", names.ResolveCallTarget(start.Token)!!.Signature)
            let scheduler = FindCall(body, names, "System.Threading.Tasks.TaskScheduler", "get_Default")
            let scheduled = FindCall(body, names, "System.Threading.Tasks.Task`1", ".ctor")
            let genericSuffix = if method.GetGenericParameters().Count > 0 { "`1" } else { "" }
            let completion = FindCall(body, names, "System.Threading.Tasks.TaskCompletionSource$genericSuffix", "get_Task")
            let handle = FindCall(body, names, "Galaxy.Base.Concurrency.OwnedTaskHandle$genericSuffix", ".ctor")
            Assert.True(scheduled.Offset < handle.Offset && completion.Offset < handle.Offset)
            Assert.True(handle.Offset < reserve.Offset && scheduler.Offset < reserve.Offset)

            let rollback = Assert.Single(body.ExceptionRegions)
            Assert.Equal(ExceptionRegionKind.Catch, rollback.Kind)
            Assert.True(reserve.Offset < rollback.TryOffset)
            Assert.True(InTry(start.Offset, rollback))
            Assert.True(InHandler(abandon.Offset, rollback) && InHandler(release.Offset, rollback))
            Assert.True(abandon.Offset < release.Offset)
            Assert.Contains(body.Instructions, inst -> inst.OpCode == ILOpCode.Rethrow &&
                inst.Offset >= rollback.HandlerOffset && inst.Offset < rollback.HandlerOffset + rollback.HandlerLength)

            for inst in body.Instructions {
                if inst.Offset <= reserve.Offset || inst.Offset == start.Offset ||
                   inst.Offset == abandon.Offset || inst.Offset == release.Offset {
                    continue
                }
                Assert.True(IsNonAllocatingPlumbing(inst),
                    "${names.FormatMethodSignature(method)}: unexpected ${inst.OpCode} after reservation at IL_${inst.Offset:X4}")
                Assert.True(inst.BranchTarget < 0 || inst.BranchTarget > reserve.Offset,
                    "The scheduling path must not branch back into setup at IL_${inst.Offset:X4}.")
                if InTry(inst.Offset, rollback) {
                    Assert.True(inst.IsLocalLoad || inst.OpCode == ILOpCode.Nop ||
                        inst.OpCode == ILOpCode.Leave || inst.OpCode == ILOpCode.Leave_s,
                        "Rollback must protect only Start, not ${inst.OpCode} at IL_${inst.Offset:X4}.")
                }
            }
        }
    }

    @Fact
    public func BothWorkersClaimBeforeAllocatingInsideTheCompletionFaultBoundary() {
        using let assembly = ManagedAssembly(Path.Combine(AppContext.BaseDirectory, "Galaxy.Base.dll"))
        let reader = assembly.Metadata
        let names = UninstantiatedTypeNames(assembly)
        let scopeType = Assert.Single(reader.TypeDefinitions.Select(handle -> reader.GetTypeDefinition(handle))
            .Where(definition -> assembly.TypeName(definition) == "Galaxy.Base.Concurrency.OwnedTaskScope"))
        let entries = scopeType.GetMethods().Select(handle -> reader.GetMethodDefinition(handle))
            .Where(method -> IsWorker(reader.GetString(method.Name))).ToArray()
        Assert.Equal(2, entries.Length)
        for entry in entries {
            let body = ILDecoder.Decode(assembly, entry)!!
            let builder = "System.Runtime.CompilerServices.AsyncTaskMethodBuilder"
            let start = FindCall(body, names, builder, "Start")
            let create = FindCall(body, names, builder, "Create")
            Assert.True(create.Offset < start.Offset)
            for inst in body.Instructions.Where(i -> i.Offset < start.Offset && i.Offset != create.Offset) {
                Assert.True(IsNonAllocatingPlumbing(inst),
                    "Worker entry allocates or calls user code before MoveNext at IL_${inst.Offset:X4}: ${inst.OpCode}")
            }
        }

        let machines = reader.TypeDefinitions.Select(handle -> reader.GetTypeDefinition(handle))
            .Where(definition -> {
                let name = assembly.TypeName(definition)
                return name.StartsWith("Galaxy.Base.Concurrency.OwnedTaskScope+<ExecuteVoidAsync>", StringComparison.Ordinal) ||
                    name.StartsWith("Galaxy.Base.Concurrency.OwnedTaskScope+<ExecuteResultAsync>", StringComparison.Ordinal)
            }).ToArray()
        Assert.Equal(2, machines.Length)
        for machine in machines {
            let moveNext = Assert.Single(machine.GetMethods().Select(handle -> reader.GetMethodDefinition(handle))
                .Where(method -> reader.GetString(method.Name) == "MoveNext"))
            let body = ILDecoder.Decode(assembly, moveNext)!!
            let claim = FindCall(body, names, "Galaxy.Base.Concurrency.OwnedTaskScope+SpawnClaim", "TryRun")
            let frame = FindCall(body, names, "Galaxy.Base.Concurrency.OwnedTaskScope+ScopeFrame", ".ctor")
            let completionType = if machine.GetGenericParameters().Count > 0 { "TaskCompletionSource`1" } else { "TaskCompletionSource" }
            let fault = FindCall(body, names, "System.Threading.Tasks.$completionType", "TrySetException")
            let boundary = Assert.Single(body.ExceptionRegions.Where(region -> region.Kind == ExceptionRegionKind.Catch &&
                InTry(claim.Offset, region) && InTry(frame.Offset, region) && InHandler(fault.Offset, region)))
            Assert.True(claim.Offset < frame.Offset && boundary.TryOffset <= claim.Offset)
            for inst in body.Instructions.Where(i -> i.Offset < claim.Offset) {
                Assert.True(IsNonAllocatingPlumbing(inst),
                    "Worker allocates or calls user code before claiming at IL_${inst.Offset:X4}: ${inst.OpCode}")
            }
        }
    }

    private func IsWorker(name string) bool -> name == "ExecuteVoidAsync" || name == "ExecuteResultAsync"

    private func InTry(offset int32, region ExceptionRegion) bool ->
        offset >= region.TryOffset && offset < region.TryOffset + region.TryLength

    private func InHandler(offset int32, region ExceptionRegion) bool ->
        offset >= region.HandlerOffset && offset < region.HandlerOffset + region.HandlerLength

    private func FindCall(body DecodedMethodBody, names UninstantiatedTypeNames, owner string, method string) ILInstruction {
        return Assert.Single(body.Instructions.Where(inst -> {
            if !inst.IsCall {
                return false
            }
            let target = names.ResolveCallTarget(inst.Token)
            return target != nil && target.DeclaringType == owner && target.MethodName == method
        }))
    }

    private func IsNonAllocatingPlumbing(inst ILInstruction) bool {
        if inst.IsLocalLoad || inst.IsLocalAddressLoad || inst.IsLocalStore {
            return true
        }
        return switch inst.OpCode {
            case ILOpCode.Nop or ILOpCode.Ldarg_0 or ILOpCode.Ldarg_1 or ILOpCode.Ldarg_2 or
                 ILOpCode.Ldarg_3 or ILOpCode.Ldarg_s or ILOpCode.Ldfld or ILOpCode.Ldflda or ILOpCode.Stfld or
                 ILOpCode.Initobj or ILOpCode.Ldnull or ILOpCode.Ldc_i4_m1 or ILOpCode.Ldc_i4_0 or ILOpCode.Ldc_i4_1 or ILOpCode.Ceq or
                 ILOpCode.Pop or ILOpCode.Dup or ILOpCode.Leave or ILOpCode.Leave_s or
                 ILOpCode.Br or ILOpCode.Br_s or ILOpCode.Brtrue or ILOpCode.Brtrue_s or
                 ILOpCode.Brfalse or ILOpCode.Brfalse_s or ILOpCode.Ret or ILOpCode.Rethrow: true
            default: false
        }
    }
}
