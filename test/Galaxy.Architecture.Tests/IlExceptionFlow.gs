package Galaxy.Architecture.Tests

import Galaxy.Architecture.Metadata
import System
import System.Collections.Generic
import System.Reflection.Metadata

internal data class IlDestination(Index int32, HasException bool)

internal class IlExceptionFlow {
    internal let Offsets Dictionary[int32, int32] = Dictionary[int32, int32]()
    internal let Entries HashSet[int32] = HashSet[int32]()
    internal let FilterOffsets HashSet[int32] = HashSet[int32]()
    private let body DecodedMethodBody
    private let reader MetadataReader

    internal init(body DecodedMethodBody, reader MetadataReader) {
        this.body = body
        this.reader = reader
        for i in 0 ... body.Instructions.Length {
            let inst = body.Instructions[i]
            Offsets[inst.Offset] = i
            if inst.BranchTarget >= 0 {
                let _ = Entries.Add(inst.BranchTarget)
            }
            Entries.UnionWith(inst.SwitchTargets)
        }
        for region in body.ExceptionRegions {
            let _ = Entries.Add(region.HandlerOffset)
            if region.Kind == ExceptionRegionKind.Filter {
                let _ = Entries.Add(region.FilterOffset)
                let _ = FilterOffsets.Add(region.FilterOffset)
            }
        }
    }

    internal func Leave(from int32, target int32) []IlDestination {
        return Unwind(from, target, false, false)
    }

    internal func ContinueRoute(route []IlDestination, tail []IlDestination) []IlDestination {
        let rest = [route.Length - 1 + tail.Length]IlDestination
        Array.Copy(route, 1, rest, 0, route.Length - 1)
        Array.Copy(tail, 0, rest, route.Length - 1, tail.Length)
        return rest
    }

    internal func CleanupExit(from int32, route []IlDestination) (bool, bool) {
        let target = route[route.Length - 1].Index
        if target < 0 {
            return (true, false)
        }
        let to = body.Instructions[target].Offset
        var exitsCleanup = false
        var staysInCleanup = false
        for region in body.ExceptionRegions {
            if IsCleanup(region) && InHandler(from, region) {
                exitsCleanup = exitsCleanup || !InHandler(to, region)
                staysInCleanup = staysInCleanup || InHandler(to, region)
            }
        }
        return (exitsCleanup, staysInCleanup)
    }

    internal func Raise(from int32, thrownType EntityHandle, includeDirectEscape bool, ignoredHandlers HashSet[int32]) [][]IlDestination {
        let routes = List[[]IlDestination]()
        let handlers = List[ExceptionRegion]()
        for region in body.ExceptionRegions {
            if (region.Kind == ExceptionRegionKind.Catch || region.Kind == ExceptionRegionKind.Filter) &&
               InTry(from, region) && !ignoredHandlers.Contains(region.HandlerOffset) {
                handlers.Add(region)
            }
        }
        // Stable ordering preserves the metadata order of sibling clauses.
        var i = 1
        while i < handlers.Count {
            let clause = handlers[i]
            var j = i
            while j > 0 && handlers[j - 1].TryLength > clause.TryLength {
                handlers[j] = handlers[j - 1]
                j -= 1
            }
            handlers[j] = clause
            i += 1
        }
        for clause in handlers {
            if clause.Kind == ExceptionRegionKind.Filter {
                // Filters run before unwinding. The remaining route is used only if accepted.
                let route = List[IlDestination]()
                route.Add(IlDestination(Offsets[clause.FilterOffset], true))
                route.AddRange(Unwind(from, clause.HandlerOffset, true, true))
                routes.Add(route.ToArray())
            } else {
                routes.Add(Unwind(from, clause.HandlerOffset, true, true))
                if (!thrownType.IsNil && clause.CatchType.Equals(thrownType)) || IsFrameworkCatchAll(clause.CatchType) {
                    return routes.ToArray()
                }
            }
        }
        let escape = Unwind(from, -1, false, true)
        if includeDirectEscape || escape.Length > 1 {
            routes.Add(escape)
        }
        return routes.ToArray()
    }

    private func Unwind(from int32, target int32, hasException bool, exceptional bool) []IlDestination {
        let exited = List[ExceptionRegion]()
        for region in body.ExceptionRegions {
            if IsCleanup(region) && (exceptional || region.Kind == ExceptionRegionKind.Finally) &&
               InTry(from, region) && !InTry(target, region) {
                exited.Add(region)
            }
        }
        exited.Sort((a, b) -> a.TryLength.CompareTo(b.TryLength))
        let route = List[IlDestination]()
        for region in exited {
            route.Add(IlDestination(Offsets[region.HandlerOffset], false))
        }
        route.Add(IlDestination(if target < 0 { -1 } else { Offsets[target] }, hasException))
        return route.ToArray()
    }

    // Equal handles in this module prove identity, including generic arguments and scope.
    // Different handles may name the same type; keep the escape route rather than guessing.
    internal func ThrownType(index int32) EntityHandle {
        let ins = body.Instructions
        if ins[index].OpCode == ILOpCode.Rethrow {
            var handler ExceptionRegion? = nil
            for region in body.ExceptionRegions {
                if (region.Kind == ExceptionRegionKind.Catch || region.Kind == ExceptionRegionKind.Filter) &&
                   InHandler(ins[index].Offset, region) &&
                   (handler == nil || region.HandlerLength < handler.Value.HandlerLength) {
                    handler = region
                }
            }
            if handler != nil && handler.Value.Kind == ExceptionRegionKind.Catch {
                return handler.Value.CatchType
            }
        }
        if ins[index].OpCode == ILOpCode.Throw && index > 0 &&
           !Entries.Contains(ins[index].Offset) && ins[index - 1].OpCode == ILOpCode.Newobj {
            let ctor = ins[index - 1].Token
            if ctor.Kind == HandleKind.MethodDefinition {
                return EntityHandle(reader.GetMethodDefinition(MethodDefinitionHandle(ctor)).GetDeclaringType())
            }
            if ctor.Kind == HandleKind.MemberReference {
                return reader.GetMemberReference(MemberReferenceHandle(ctor)).Parent
            }
        }
        return EntityHandle()
    }

    private func IsFrameworkCatchAll(handle EntityHandle) bool {
        if handle.Kind != HandleKind.TypeReference {
            return false
        }
        let type = reader.GetTypeReference(TypeReferenceHandle(handle))
        let name = reader.GetString(type.Name)
        if reader.GetString(type.Namespace) != "System" || (name != "Object" && name != "Exception") ||
           type.ResolutionScope.Kind != HandleKind.AssemblyReference {
            return false
        }
        let definingAssembly = reader.GetAssemblyReference(AssemblyReferenceHandle(type.ResolutionScope)).GetAssemblyName()
        let key = definingAssembly.GetPublicKeyToken()
        if key == nil {
            return false
        }
        let token = Convert.ToHexString(key)
        return (definingAssembly.Name == "System.Runtime" && token == "B03F5F7F11D50A3A") ||
               (definingAssembly.Name == "System.Private.CoreLib" && token == "7CEC85D7BEA7798E") ||
               (definingAssembly.Name == "mscorlib" && token == "B77A5C561934E089")
    }

    // Unknown opcodes are treated as throwing; only side-effect-free IL plumbing is exempt.
    internal func MayThrow(inst ILInstruction) bool {
        if inst.IsLocalLoad || inst.IsLocalAddressLoad || inst.IsLocalStore || inst.BranchTarget >= 0 {
            return false
        }
        return switch inst.OpCode {
            case ILOpCode.Nop or ILOpCode.Break or ILOpCode.Dup or ILOpCode.Pop or
                 ILOpCode.Ldarg_0 or ILOpCode.Ldarg_1 or ILOpCode.Ldarg_2 or ILOpCode.Ldarg_3 or
                 ILOpCode.Ldarg or ILOpCode.Ldarg_s or ILOpCode.Ldarga or ILOpCode.Ldarga_s or
                 ILOpCode.Starg or ILOpCode.Starg_s or ILOpCode.Ldnull or
                 ILOpCode.Ldc_i4_m1 or ILOpCode.Ldc_i4_0 or ILOpCode.Ldc_i4_1 or ILOpCode.Ldc_i4_2 or
                 ILOpCode.Ldc_i4_3 or ILOpCode.Ldc_i4_4 or ILOpCode.Ldc_i4_5 or ILOpCode.Ldc_i4_6 or
                 ILOpCode.Ldc_i4_7 or ILOpCode.Ldc_i4_8 or ILOpCode.Ldc_i4_s or ILOpCode.Ldc_i4 or
                 ILOpCode.Ldc_i8 or ILOpCode.Ldc_r4 or ILOpCode.Ldc_r8 or
                 ILOpCode.Add or ILOpCode.Sub or ILOpCode.Mul or ILOpCode.Neg or ILOpCode.Not or
                 ILOpCode.And or ILOpCode.Or or ILOpCode.Xor or ILOpCode.Shl or ILOpCode.Shr or ILOpCode.Shr_un or
                 ILOpCode.Ceq or ILOpCode.Cgt or ILOpCode.Cgt_un or ILOpCode.Clt or ILOpCode.Clt_un or
                 ILOpCode.Switch or ILOpCode.Ret or ILOpCode.Endfinally or ILOpCode.Endfilter or
                 ILOpCode.Constrained or ILOpCode.Volatile or ILOpCode.Readonly or ILOpCode.Tail or ILOpCode.Unaligned: false
            default: true
        }
    }

    private func InTry(offset int32, region ExceptionRegion) bool ->
        offset >= region.TryOffset && offset < region.TryOffset + region.TryLength

    private func InHandler(offset int32, region ExceptionRegion) bool ->
        offset >= region.HandlerOffset && offset < region.HandlerOffset + region.HandlerLength

    private func IsCleanup(region ExceptionRegion) bool ->
        region.Kind == ExceptionRegionKind.Finally || region.Kind == ExceptionRegionKind.Fault
}
