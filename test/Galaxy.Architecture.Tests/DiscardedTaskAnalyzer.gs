package Galaxy.Architecture.Tests

import Galaxy.Architecture.Metadata
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Reflection.Metadata

internal class DiscardedTaskAnalyzer {
    private class FlowState {
        internal let Stack List[HashSet[int32]]
        internal let Slots Dictionary[string, HashSet[int32]]

        internal init(stack List[HashSet[int32]], slots Dictionary[string, HashSet[int32]]) {
            Stack = stack
            Slots = slots
        }

        internal func Clone() FlowState {
            let stackCopy = List[HashSet[int32]](Stack.Count)
            for item in Stack {
                stackCopy.Add(HashSet[int32](item))
            }
            let slotsCopy = Dictionary[string, HashSet[int32]](Slots.Count, StringComparer.Ordinal)
            for kv in Slots {
                slotsCopy[kv.Key] = HashSet[int32](kv.Value)
            }
            return FlowState(stackCopy, slotsCopy)
        }

        internal func Push(set HashSet[int32]) {
            Stack.Add(set)
        }

        internal func PushEmpty() {
            Stack.Add(HashSet[int32]())
        }

        internal func Pop() HashSet[int32] {
            if Stack.Count == 0 {
                return HashSet[int32]()
            }
            let last = Stack.Count - 1
            let value = Stack[last]
            Stack.RemoveAt(last)
            return value
        }

        internal func Peek() HashSet[int32] {
            if Stack.Count == 0 {
                return HashSet[int32]()
            }
            return HashSet[int32](Stack[Stack.Count - 1])
        }

        internal func RemoveProdFromAllSlots(prod int32) {
            let emptyKeys = List[string]()
            for kv in Slots {
                let _ = kv.Value.Remove(prod)
                if kv.Value.Count == 0 {
                    emptyKeys.Add(kv.Key)
                }
            }
            for key in emptyKeys {
                let _ = Slots.Remove(key)
            }
        }

        internal func IsProdAliasedOutsideSlot(prod int32, excludedSlot string) bool {
            for item in Stack {
                if item.Contains(prod) {
                    return true
                }
            }
            for kv in Slots {
                if kv.Key != excludedSlot && kv.Value.Contains(prod) {
                    return true
                }
            }
            return false
        }
    }

    private let typeNames UninstantiatedTypeNames
    private let rawTypeName string
    private let isMoveNext bool
    private let siteKey string

    internal init(
        typeNames UninstantiatedTypeNames,
        rawTypeName string,
        isMoveNext bool,
        siteKey string
    ) {
        this.typeNames = typeNames
        this.rawTypeName = rawTypeName
        this.isMoveNext = isMoveNext
        this.siteKey = siteKey
    }

    internal func Analyze(body DecodedMethodBody, violations List[string]) {
        let ins = body.Instructions
        let count = ins.Length
        if count == 0 {
            return
        }

        // Identify all tracked Task / ValueTask / OwnedTaskHandle production instructions first.
        let prodTargets = Dictionary[int32, CallTarget]()
        let callInfos = [count]CallInfo?
        for i in 0 ... count {
            let inst = ins[i]
            if !inst.IsCall {
                continue
            }
            let info = typeNames.ResolveCallInfo(inst.OpCode, inst.Token)
            callInfos[i] = info
            if info == nil {
                continue
            }
            if IsTrackedProduction(inst.OpCode, info) {
                prodTargets[i] = info.Target
            }
        }

        if prodTargets.Count == 0 {
            return
        }

        let offsetToIndex = Dictionary[int32, int32](count)
        for i in 0 ... count {
            offsetToIndex[ins[i].Offset] = i
        }

        let inStates = [count]FlowState?
        let queue = Queue[int32]()
        let regions = body.ExceptionRegions

        SeedState(0, FlowState(List[HashSet[int32]](), Dictionary[string, HashSet[int32]](StringComparer.Ordinal)), inStates, queue)
        for region in regions {
            if offsetToIndex.TryGetValue(region.HandlerOffset, out let handlerIdx) {
                let handlerStack = List[HashSet[int32]]()
                if region.Kind == ExceptionRegionKind.Catch || region.Kind == ExceptionRegionKind.Filter {
                    handlerStack.Add(HashSet[int32]())
                }
                SeedState(handlerIdx, FlowState(handlerStack, Dictionary[string, HashSet[int32]](StringComparer.Ordinal)), inStates, queue)
            }
            if region.Kind == ExceptionRegionKind.Filter && offsetToIndex.TryGetValue(region.FilterOffset, out let filterIdx) {
                let filterStack = List[HashSet[int32]]()
                filterStack.Add(HashSet[int32]())
                SeedState(filterIdx, FlowState(filterStack, Dictionary[string, HashSet[int32]](StringComparer.Ordinal)), inStates, queue)
            }
        }

        let consumedProds = HashSet[int32]()
        let poppedProds = HashSet[int32]()
        let overwrittenProds = HashSet[int32]()

        while queue.Count > 0 {
            let i = queue.Dequeue()
            let inst = ins[i]
            let state = inStates[i]!!.Clone()

            // Propagate slot state into enclosing exception handlers before executing inst.
            for region in regions {
                if inst.Offset < region.TryOffset || inst.Offset >= region.TryOffset + region.TryLength {
                    continue
                }
                if offsetToIndex.TryGetValue(region.HandlerOffset, out let handlerIdx) {
                    let hStack = List[HashSet[int32]]()
                    if region.Kind == ExceptionRegionKind.Catch || region.Kind == ExceptionRegionKind.Filter {
                        hStack.Add(HashSet[int32]())
                    }
                    let hSlots = CloneSlots(state.Slots)
                    SeedState(handlerIdx, FlowState(hStack, hSlots), inStates, queue)
                }
                if region.Kind == ExceptionRegionKind.Filter && offsetToIndex.TryGetValue(region.FilterOffset, out let filterIdx) {
                    let fStack = List[HashSet[int32]]()
                    fStack.Add(HashSet[int32]())
                    let fSlots = CloneSlots(state.Slots)
                    SeedState(filterIdx, FlowState(fStack, fSlots), inStates, queue)
                }
            }

            StepInstruction(i, inst, callInfos[i], prodTargets, state, consumedProds, poppedProds, overwrittenProds)

            let op = inst.OpCode
            if op == ILOpCode.Ret || op == ILOpCode.Throw || op == ILOpCode.Rethrow ||
               op == ILOpCode.Endfinally || op == ILOpCode.Endfilter || op == ILOpCode.Jmp {
                continue
            }

            if op == ILOpCode.Leave || op == ILOpCode.Leave_s {
                state.Stack.Clear()
                if offsetToIndex.TryGetValue(inst.BranchTarget, out let targetIdx) {
                    SeedState(targetIdx, state, inStates, queue)
                }
                continue
            }

            if op == ILOpCode.Br || op == ILOpCode.Br_s {
                if offsetToIndex.TryGetValue(inst.BranchTarget, out let targetIdx) {
                    SeedState(targetIdx, state, inStates, queue)
                }
                continue
            }

            if op == ILOpCode.Switch {
                for targetOffset in inst.SwitchTargets {
                    if offsetToIndex.TryGetValue(targetOffset, out let targetIdx) {
                        SeedState(targetIdx, state.Clone(), inStates, queue)
                    }
                }
                if i + 1 < count {
                    SeedState(i + 1, state, inStates, queue)
                }
                continue
            }

            if inst.BranchTarget >= 0 {
                if offsetToIndex.TryGetValue(inst.BranchTarget, out let targetIdx) {
                    SeedState(targetIdx, state.Clone(), inStates, queue)
                }
                if i + 1 < count {
                    SeedState(i + 1, state, inStates, queue)
                }
                continue
            }

            if i + 1 < count {
                SeedState(i + 1, state, inStates, queue)
            }
        }

        let orderedProds = List[int32](prodTargets.Keys)
        orderedProds.Sort()
        for prodIdx in orderedProds {
            let target = prodTargets[prodIdx]
            let offset = ins[prodIdx].Offset
            if overwrittenProds.Contains(prodIdx) {
                violations.Add(
                    "DiscardedTask: $siteKey overwrites unconsumed ${target.DeclaringType}::${target.MethodName} at IL_${offset:X4}"
                )
            } else if !consumedProds.Contains(prodIdx) {
                violations.Add(
                    "DiscardedTask: $siteKey discards ${target.DeclaringType}::${target.MethodName} at IL_${offset:X4}"
                )
            }
        }
    }

    private func StepInstruction(
        index int32,
        inst ILInstruction,
        callInfo CallInfo?,
        prodTargets Dictionary[int32, CallTarget],
        state FlowState,
        consumedProds HashSet[int32],
        poppedProds HashSet[int32],
        overwrittenProds HashSet[int32]
    ) {
        let op = inst.OpCode

        if inst.IsCall {
            if let info = callInfo {
                for _ in 0 ... info.PopCount {
                    MarkConsumed(state.Pop(), state, consumedProds)
                }
                if prodTargets.ContainsKey(index) {
                    let set = HashSet[int32]()
                    let _ = set.Add(index)
                    state.Push(set)
                } else if info.PushesResult {
                    state.PushEmpty()
                }
            } else {
                state.Stack.Clear()
            }
            return
        }

        if op == ILOpCode.Pop {
            let popped = state.Pop()
            for prod in popped {
                let _ = poppedProds.Add(prod)
            }
            return
        }

        if inst.IsLocalStore && inst.LocalOrArgIndex >= 0 {
            let value = state.Pop()
            StoreSlot("L:${inst.LocalOrArgIndex}", value, state, overwrittenProds)
            return
        }

        if (inst.IsLocalLoad || inst.IsLocalAddressLoad) && inst.LocalOrArgIndex >= 0 {
            if state.Slots.TryGetValue("L:${inst.LocalOrArgIndex}", out let existing) {
                state.Push(HashSet[int32](existing))
            } else {
                state.PushEmpty()
            }
            return
        }

        if op == ILOpCode.Stfld {
            let value = state.Pop()
            let _ = state.Pop()
            if let field = typeNames.ResolveFieldTarget(inst.Token) {
                if isMoveNext && field.OwnerType == rawTypeName {
                    StoreSlot("F:${field.FieldName}", value, state, overwrittenProds)
                    return
                }
            }
            MarkConsumed(value, state, consumedProds)
            return
        }

        if op == ILOpCode.Ldfld || op == ILOpCode.Ldflda {
            let _ = state.Pop()
            if let field = typeNames.ResolveFieldTarget(inst.Token) {
                if isMoveNext && field.OwnerType == rawTypeName {
                    if state.Slots.TryGetValue("F:${field.FieldName}", out let existing) {
                        state.Push(HashSet[int32](existing))
                        return
                    }
                }
            }
            state.PushEmpty()
            return
        }

        if op == ILOpCode.Dup {
            state.Push(state.Peek())
            return
        }

        if op == ILOpCode.Box || op == ILOpCode.Castclass || op == ILOpCode.Isinst ||
           op == ILOpCode.Unbox || op == ILOpCode.Unbox_any {
            let v = state.Pop()
            state.Push(v)
            return
        }

        if op == ILOpCode.Ret {
            if state.Stack.Count > 0 {
                MarkConsumed(state.Pop(), state, consumedProds)
            }
            return
        }

        if op == ILOpCode.Stsfld || op == ILOpCode.Starg || op == ILOpCode.Starg_s {
            MarkConsumed(state.Pop(), state, consumedProds)
            return
        }

        if op == ILOpCode.Stind_ref || op == ILOpCode.Stind_i1 || op == ILOpCode.Stind_i2 ||
           op == ILOpCode.Stind_i4 || op == ILOpCode.Stind_i8 || op == ILOpCode.Stind_r4 ||
           op == ILOpCode.Stind_r8 || op == ILOpCode.Stind_i || op == ILOpCode.Stobj {
            MarkConsumed(state.Pop(), state, consumedProds)
            let _ = state.Pop()
            return
        }

        if op == ILOpCode.Stelem || op == ILOpCode.Stelem_ref || op == ILOpCode.Stelem_i ||
           op == ILOpCode.Stelem_i1 || op == ILOpCode.Stelem_i2 || op == ILOpCode.Stelem_i4 ||
           op == ILOpCode.Stelem_i8 || op == ILOpCode.Stelem_r4 || op == ILOpCode.Stelem_r8 {
            MarkConsumed(state.Pop(), state, consumedProds)
            let _ = state.Pop()
            let _ = state.Pop()
            return
        }

        if op == ILOpCode.Calli {
            while state.Stack.Count > 0 {
                MarkConsumed(state.Pop(), state, consumedProds)
            }
            return
        }

        // Remaining standard CIL stack effects.
        switch op {
            case ILOpCode.Nop or ILOpCode.Break or ILOpCode.Br or ILOpCode.Br_s or
                 ILOpCode.Leave or ILOpCode.Leave_s or ILOpCode.Endfinally or ILOpCode.Rethrow or
                 ILOpCode.Volatile or ILOpCode.Tail or ILOpCode.Unaligned or
                 ILOpCode.Constrained or ILOpCode.Readonly {
            }
            case ILOpCode.Ldarg_0 or ILOpCode.Ldarg_1 or ILOpCode.Ldarg_2 or ILOpCode.Ldarg_3 or
                 ILOpCode.Ldarg_s or ILOpCode.Ldarg or ILOpCode.Ldarga_s or ILOpCode.Ldarga or
                 ILOpCode.Ldnull or ILOpCode.Ldc_i4_m1 or
                 ILOpCode.Ldc_i4_0 or ILOpCode.Ldc_i4_1 or ILOpCode.Ldc_i4_2 or ILOpCode.Ldc_i4_3 or
                 ILOpCode.Ldc_i4_4 or ILOpCode.Ldc_i4_5 or ILOpCode.Ldc_i4_6 or ILOpCode.Ldc_i4_7 or ILOpCode.Ldc_i4_8 or
                 ILOpCode.Ldc_i4_s or ILOpCode.Ldc_i4 or ILOpCode.Ldc_i8 or ILOpCode.Ldc_r4 or ILOpCode.Ldc_r8 or
                 ILOpCode.Ldsfld or ILOpCode.Ldsflda or ILOpCode.Ldstr or ILOpCode.Ldtoken or
                 ILOpCode.Ldftn or ILOpCode.Arglist or ILOpCode.Sizeof {
                state.PushEmpty()
            }
            case ILOpCode.Brfalse or ILOpCode.Brfalse_s or ILOpCode.Brtrue or ILOpCode.Brtrue_s or
                 ILOpCode.Switch or ILOpCode.Throw or ILOpCode.Endfilter or ILOpCode.Initobj {
                let _ = state.Pop()
            }
            case ILOpCode.Beq or ILOpCode.Beq_s or ILOpCode.Bge or ILOpCode.Bge_s or
                 ILOpCode.Bgt or ILOpCode.Bgt_s or ILOpCode.Ble or ILOpCode.Ble_s or
                 ILOpCode.Blt or ILOpCode.Blt_s or ILOpCode.Bne_un or ILOpCode.Bne_un_s or
                 ILOpCode.Bge_un or ILOpCode.Bge_un_s or ILOpCode.Bgt_un or ILOpCode.Bgt_un_s or
                 ILOpCode.Ble_un or ILOpCode.Ble_un_s or ILOpCode.Blt_un or ILOpCode.Blt_un_s or
                 ILOpCode.Cpobj {
                let _ = state.Pop()
                let _ = state.Pop()
            }
            case ILOpCode.Cpblk or ILOpCode.Initblk {
                let _ = state.Pop()
                let _ = state.Pop()
                let _ = state.Pop()
            }
            case ILOpCode.Add or ILOpCode.Sub or ILOpCode.Mul or ILOpCode.Div or ILOpCode.Div_un or
                 ILOpCode.Rem or ILOpCode.Rem_un or ILOpCode.And or ILOpCode.Or or ILOpCode.Xor or
                 ILOpCode.Shl or ILOpCode.Shr or ILOpCode.Shr_un or
                 ILOpCode.Add_ovf or ILOpCode.Add_ovf_un or ILOpCode.Mul_ovf or ILOpCode.Mul_ovf_un or
                 ILOpCode.Sub_ovf or ILOpCode.Sub_ovf_un or
                 ILOpCode.Ceq or ILOpCode.Cgt or ILOpCode.Cgt_un or ILOpCode.Clt or ILOpCode.Clt_un or
                 ILOpCode.Ldelem or ILOpCode.Ldelema or ILOpCode.Ldelem_i1 or ILOpCode.Ldelem_u1 or
                 ILOpCode.Ldelem_i2 or ILOpCode.Ldelem_u2 or ILOpCode.Ldelem_i4 or ILOpCode.Ldelem_u4 or
                 ILOpCode.Ldelem_i8 or ILOpCode.Ldelem_i or ILOpCode.Ldelem_r4 or ILOpCode.Ldelem_r8 or
                 ILOpCode.Ldelem_ref {
                let _ = state.Pop()
                let _ = state.Pop()
                state.PushEmpty()
            }
            default {
                // Unary operations: Neg, Not, Conv_*, Ldind_*, Ldobj, Ldlen, Newarr, Ckfinite, Localloc, Refany*, Mkrefany, Ldvirtftn.
                let _ = state.Pop()
                state.PushEmpty()
            }
        }
    }

    private func StoreSlot(
        slotKey string,
        incoming HashSet[int32],
        state FlowState,
        overwrittenProds HashSet[int32]
    ) {
        if state.Slots.TryGetValue(slotKey, out let existing) {
            for oldProd in existing {
                if !incoming.Contains(oldProd) && !state.IsProdAliasedOutsideSlot(oldProd, slotKey) {
                    let _ = overwrittenProds.Add(oldProd)
                }
            }
        }
        if incoming.Count > 0 {
            state.Slots[slotKey] = HashSet[int32](incoming)
        } else {
            let _ = state.Slots.Remove(slotKey)
        }
    }

    private func MarkConsumed(values HashSet[int32], state FlowState, consumedProds HashSet[int32]) {
        for prod in values {
            let _ = consumedProds.Add(prod)
            state.RemoveProdFromAllSlots(prod)
        }
    }

    private func CloneSlots(slots Dictionary[string, HashSet[int32]]) Dictionary[string, HashSet[int32]] {
        let copy = Dictionary[string, HashSet[int32]](slots.Count, StringComparer.Ordinal)
        for kv in slots {
            copy[kv.Key] = HashSet[int32](kv.Value)
        }
        return copy
    }

    private func SeedState(
        index int32,
        candidate FlowState,
        inStates []FlowState?,
        queue Queue[int32]
    ) {
        if inStates[index] == nil {
            inStates[index] = candidate.Clone()
            queue.Enqueue(index)
            return
        }

        let existing = inStates[index]!!
        var changed = false

        let commonDepth = if existing.Stack.Count < candidate.Stack.Count {
            existing.Stack.Count
        } else {
            candidate.Stack.Count
        }
        for s in 0 ... commonDepth {
            for prod in candidate.Stack[s] {
                if existing.Stack[s].Add(prod) {
                    changed = true
                }
            }
        }
        if candidate.Stack.Count > existing.Stack.Count {
            for s in existing.Stack.Count ... candidate.Stack.Count {
                existing.Stack.Add(HashSet[int32](candidate.Stack[s]))
            }
            changed = true
        }

        for kv in candidate.Slots {
            if existing.Slots.TryGetValue(kv.Key, out let targetSet) {
                for prod in kv.Value {
                    if targetSet.Add(prod) {
                        changed = true
                    }
                }
            } else if kv.Value.Count > 0 {
                existing.Slots[kv.Key] = HashSet[int32](kv.Value)
                changed = true
            }
        }

        if changed {
            queue.Enqueue(index)
        }
    }

    private func IsTrackedProduction(opCode ILOpCode, info CallInfo) bool {
        if IsSpawnTarget(info.Target) {
            return true
        }
        if let produced = info.ProducedType {
            if IsTaskLikeType(produced.Name) {
                if opCode == ILOpCode.Newobj {
                    return true
                }
                return !IsSentinelTaskPropertyGetter(info.Target)
            }
        }
        return false
    }

    private func IsSpawnTarget(target CallTarget) bool {
        if target.MethodName == "Run" && target.DeclaringType == "System.Threading.Tasks.Task" {
            return true
        }
        if target.MethodName == "StartNew" &&
           (target.DeclaringType == "System.Threading.Tasks.TaskFactory" ||
            target.DeclaringType == "System.Threading.Tasks.TaskFactory`1") {
            return true
        }
        if target.MethodName == "Spawn" && target.DeclaringType == "Galaxy.Base.Concurrency.OwnedTaskScope" {
            return true
        }
        return false
    }

    private func IsTaskLikeType(typeName string) bool {
        return switch typeName {
            case "System.Threading.Tasks.Task" or
                 "System.Threading.Tasks.Task`1" or
                 "System.Threading.Tasks.ValueTask" or
                 "System.Threading.Tasks.ValueTask`1" or
                 "Galaxy.Base.Concurrency.OwnedTaskHandle" or
                 "Galaxy.Base.Concurrency.OwnedTaskHandle`1": true
            default: false
        }
    }

    private func IsSentinelTaskPropertyGetter(target CallTarget) bool {
        if target.MethodName == "get_CompletedTask" &&
           (target.DeclaringType == "System.Threading.Tasks.Task" ||
            target.DeclaringType == "System.Threading.Tasks.ValueTask") {
            return true
        }
        if target.MethodName == "get_Task" &&
           (target.DeclaringType == "System.Threading.Tasks.TaskCompletionSource" ||
            target.DeclaringType == "System.Threading.Tasks.TaskCompletionSource`1" ||
            target.DeclaringType == "System.Runtime.CompilerServices.AsyncTaskMethodBuilder" ||
            target.DeclaringType == "System.Runtime.CompilerServices.AsyncTaskMethodBuilder`1" ||
            target.DeclaringType == "System.Runtime.CompilerServices.AsyncValueTaskMethodBuilder" ||
            target.DeclaringType == "System.Runtime.CompilerServices.AsyncValueTaskMethodBuilder`1") {
            return true
        }
        if target.MethodName == "get_Completion" &&
           (target.DeclaringType == "Galaxy.Base.Concurrency.OwnedTaskHandle" ||
            target.DeclaringType == "Galaxy.Base.Concurrency.OwnedTaskHandle`1") {
            return true
        }
        return false
    }
}
