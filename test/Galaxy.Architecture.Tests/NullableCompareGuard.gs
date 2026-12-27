package Galaxy.Architecture.Tests

import Galaxy.Architecture.Metadata
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Reflection
import System.Reflection.Emit
import System.Reflection.Metadata

internal shared class NullableCompareGuard {
    private let opCodes Dictionary[ILOpCode, OpCode] = ReadOpCodes()

    internal func Check(assembly ManagedAssembly) []string {
        let reader = assembly.Metadata
        let names = UninstantiatedTypeNames(assembly)
        let findings = List[string]()
        for handle in reader.MethodDefinitions {
            let method = reader.GetMethodDefinition(handle)
            let body = ILDecoder.Decode(assembly, method)
            if body == nil { continue }
            let instructions = body.Instructions
            if !Array.Exists(instructions, inst -> IsCompare(inst.OpCode)) { continue }

            let localSignature = assembly.Image.GetMethodBody(method.RelativeVirtualAddress).LocalSignature
            let locals = if localSignature.IsNil { ImmutableArray[ResolvedType].Empty } else {
                reader.GetStandaloneSignature(localSignature)
                    .DecodeLocalSignature[ResolvedType, GenericTypeContext](names, GenericTypeContext.Empty)
            }
            let signature = method.DecodeSignature[ResolvedType, GenericTypeContext](names, GenericTypeContext.Empty)
            let hits = FindComparisons(assembly, names, body, locals, signature)
            for i in 0 ... instructions.Length {
                if !hits[i] { continue }
                let inst = instructions[i]
                let owner = assembly.TypeName(reader.GetTypeDefinition(method.GetDeclaringType()))
                let member = reader.GetString(method.Name)
                findings.Add("NullableCompare: ${assembly.Name}|$owner::$member at IL_${inst.Offset:X4}: ${opCodes[inst.OpCode].Name} on a Nullable<T> value")
            }
        }
        return findings.ToArray()
    }

    private func FindComparisons(
        assembly ManagedAssembly, names UninstantiatedTypeNames, body DecodedMethodBody,
        locals ImmutableArray[ResolvedType], signature MethodSignature[ResolvedType]
    ) []bool {
        let instructions = body.Instructions
        let offsets = Dictionary[int32, int32](instructions.Length)
        let incoming = [instructions.Length]([]bool)?
        let pending = Queue[int32]()
        let hits = [instructions.Length]bool
        let empty = Array.Empty[bool]()
        for i in 0 ... instructions.Length {
            offsets.Add(instructions[i].Offset, i)
        }
        Merge(incoming, pending, 0, empty)
        for region in body.ExceptionRegions {
            let hasException = region.Kind == ExceptionRegionKind.Catch || region.Kind == ExceptionRegionKind.Filter
            Merge(incoming, pending, offsets[region.HandlerOffset], if hasException { []bool{false} } else { empty })
            if region.Kind == ExceptionRegionKind.Filter {
                Merge(incoming, pending, offsets[region.FilterOffset], []bool{false})
            }
        }

        // Leave empties the evaluation stack. Handlers are seeded independently because
        // exceptional edges do not carry the stack of the throwing instruction.
        for start in 0 ... instructions.Length {
            if incoming[start] == nil { Merge(incoming, pending, start, empty) }
            while pending.TryDequeue(out let index) {
                let inst = instructions[index]
                let op = inst.OpCode
                let stack = incoming[index]!!
                if IsCompare(op) && stack.Length >= 2 && (stack[stack.Length - 1] || stack[stack.Length - 2]) {
                    hits[index] = true
                }
                let kind = opCodes[op]
                if kind.FlowControl == FlowControl.Return || kind.FlowControl == FlowControl.Throw || op == ILOpCode.Jmp {
                    continue
                }
                let leaving = op == ILOpCode.Leave || op == ILOpCode.Leave_s
                let next ([]bool)? = if leaving { empty } else { Transfer(assembly, names, inst, kind, stack, locals, signature) }
                if next == nil { continue }
                if inst.BranchTarget >= 0 {
                    Merge(incoming, pending, offsets[inst.BranchTarget], next)
                }
                for target in inst.SwitchTargets {
                    Merge(incoming, pending, offsets[target], next)
                }
                if kind.FlowControl != FlowControl.Branch && index + 1 < instructions.Length {
                    Merge(incoming, pending, index + 1, next)
                }
            }
        }
        return hits
    }

    private func Merge(incoming []([]bool)?, pending Queue[int32], index int32, stack []bool) {
        let previous = incoming[index]
        if previous == nil {
            incoming[index] = stack
            pending.Enqueue(index)
            return
        }
        if previous.Length != stack.Length { return }
        var merged ([]bool)? = nil
        // A nullable value on either incoming path is enough to flag a compare.
        for i in 0 ... stack.Length {
            if stack[i] && !previous[i] {
                if merged == nil { merged = []bool(previous.Clone()) }
                merged[i] = true
            }
        }
        if merged != nil {
            incoming[index] = merged
            pending.Enqueue(index)
        }
    }

    private func Transfer(
        assembly ManagedAssembly, names UninstantiatedTypeNames, inst ILInstruction, kind OpCode, stack []bool,
        locals ImmutableArray[ResolvedType], signature MethodSignature[ResolvedType]
    ) ([]bool)? {
        let op = inst.OpCode
        var nullableValue = false
        var pop = PopCount(kind.StackBehaviourPop)
        var push = PushCount(kind.StackBehaviourPush)
        if inst.IsCall || op == ILOpCode.Calli {
            let call = names.ResolveCallInfo(op, inst.Token)
            if call == nil { return nil }
            pop = call.PopCount + (if op == ILOpCode.Calli { 1 } else { 0 })
            push = if call.PushesResult { 1 } else { 0 }
            nullableValue = IsNullableValue(call.ProducedType)
        } else if inst.IsLocalLoad {
            nullableValue = IsNullableValue(locals[inst.LocalOrArgIndex])
        } else if op is ILOpCode.Ldarg or ILOpCode.Ldarg_s or ILOpCode.Ldarg_0 or
                        ILOpCode.Ldarg_1 or ILOpCode.Ldarg_2 or ILOpCode.Ldarg_3 {
            let parameter = inst.LocalOrArgIndex - (if signature.Header.IsInstance { 1 } else { 0 })
            nullableValue = parameter >= 0 && IsNullableValue(signature.ParameterTypes[parameter])
        } else if op is ILOpCode.Ldfld or ILOpCode.Ldsfld {
            nullableValue = IsNullableValue(FieldType(assembly, names, inst.Token))
        } else if op is ILOpCode.Ldobj or ILOpCode.Unbox_any or ILOpCode.Ldelem {
            nullableValue = IsNullableValue(names.ResolveType(inst.Token))
        } else if op == ILOpCode.Dup && stack.Length > 0 {
            nullableValue = stack[stack.Length - 1]
        }
        if pop > stack.Length { return nil }
        if pop == 0 && push == 0 { return stack }
        let remaining = stack.Length - pop
        if remaining + push == 0 { return Array.Empty[bool]() }
        let next = [remaining + push]bool
        Array.Copy(stack, next, remaining)
        for i in remaining ... next.Length {
            next[i] = nullableValue
        }
        return next
    }

    private func FieldType(assembly ManagedAssembly, names UninstantiatedTypeNames, handle EntityHandle) ResolvedType? {
        let reader = assembly.Metadata
        if handle.Kind == HandleKind.FieldDefinition {
            return reader.GetFieldDefinition(FieldDefinitionHandle(handle))
                .DecodeSignature[ResolvedType, GenericTypeContext](names, GenericTypeContext.Empty)
        }
        if handle.Kind == HandleKind.MemberReference {
            let field = reader.GetMemberReference(MemberReferenceHandle(handle))
            let context = GenericTypeContext(names.ResolveType(field.Parent).GenericArgs, ImmutableArray[ResolvedType].Empty)
            return field.DecodeFieldSignature[ResolvedType, GenericTypeContext](names, context)
        }
        return nil
    }

    private func IsNullableValue(type ResolvedType?) bool ->
        type != nil && type.Name == "System.Nullable`1" && type.GenericArgs.Length == 1

    private func IsCompare(op ILOpCode) bool ->
        (op >= ILOpCode.Ceq && op <= ILOpCode.Clt_un) ||
        (op >= ILOpCode.Beq_s && op <= ILOpCode.Blt_un_s) ||
        (op >= ILOpCode.Beq && op <= ILOpCode.Blt_un)

    private func PopCount(behavior StackBehaviour) int32 {
        return switch behavior {
            case StackBehaviour.Pop0 or StackBehaviour.Varpop: 0
            case StackBehaviour.Pop1 or StackBehaviour.Popi or StackBehaviour.Popref: 1
            case StackBehaviour.Pop1_pop1 or StackBehaviour.Popi_pop1 or StackBehaviour.Popi_popi or
                 StackBehaviour.Popi_popi8 or StackBehaviour.Popi_popr4 or StackBehaviour.Popi_popr8 or
                 StackBehaviour.Popref_pop1 or StackBehaviour.Popref_popi: 2
            default: 3
        }
    }

    private func PushCount(behavior StackBehaviour) int32 ->
        if behavior == StackBehaviour.Push0 || behavior == StackBehaviour.Varpush { 0 }
        else if behavior == StackBehaviour.Push1_push1 { 2 } else { 1 }

    private func ReadOpCodes() Dictionary[ILOpCode, OpCode] {
        let result = Dictionary[ILOpCode, OpCode]()
        for field in typeof(OpCodes).GetFields(BindingFlags.Public | BindingFlags.Static) {
            if field.GetValue(nil) is OpCode op {
                result[ILOpCode(int32(op.Value) & 0xFFFF)] = op
            }
        }
        return result
    }
}
