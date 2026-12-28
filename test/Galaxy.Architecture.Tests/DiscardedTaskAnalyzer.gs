package Galaxy.Architecture.Tests

import Galaxy.Architecture.Metadata
import System
import System.Collections.Generic
import System.Reflection.Metadata

internal class DiscardedTaskAnalyzer {
    private const MaxPathsPerInstruction int32 = 64
    private const StaticAddress string = "static"

    private class Value {
        internal let Prods HashSet[int32]
        internal let Address string?

        internal init(prods HashSet[int32], address string? = nil) {
            Prods = prods
            Address = address
        }

        internal func Copy() Value -> Value(HashSet[int32](Prods), Address)
        internal func Equivalent(other Value) bool -> Address == other.Address && Prods.SetEquals(other.Prods)
    }

    private class FlowState {
        internal let Stack List[Value]
        internal let Slots Dictionary[string, Value]
        internal let Pending HashSet[int32]
        internal var Unwind []IlDestination = Array.Empty[IlDestination]()

        internal init(stack List[Value], slots Dictionary[string, Value], pending HashSet[int32]) {
            Stack = stack
            Slots = slots
            Pending = pending
        }

        internal init() {
            Stack = List[Value]()
            Slots = Dictionary[string, Value](StringComparer.Ordinal)
            Pending = HashSet[int32]()
        }

        internal func Clone() FlowState {
            let stackCopy = List[Value](Stack.Count)
            for item in Stack {
                stackCopy.Add(item.Copy())
            }
            let slotsCopy = Dictionary[string, Value](Slots.Count, StringComparer.Ordinal)
            for kv in Slots {
                slotsCopy[kv.Key] = kv.Value.Copy()
            }
            let copy = FlowState(stackCopy, slotsCopy, HashSet[int32](Pending))
            copy.Unwind = Unwind
            return copy
        }

        internal func Equivalent(other FlowState) bool {
            if Stack.Count != other.Stack.Count || Slots.Count != other.Slots.Count ||
               !Pending.SetEquals(other.Pending) || Unwind.Length != other.Unwind.Length {
                return false
            }
            for i in 0 ... Unwind.Length {
                if Unwind[i].Index != other.Unwind[i].Index || Unwind[i].HasException != other.Unwind[i].HasException {
                    return false
                }
            }
            for i in 0 ... Stack.Count {
                if !Stack[i].Equivalent(other.Stack[i]) {
                    return false
                }
            }
            for kv in Slots {
                if !other.Slots.TryGetValue(kv.Key, out let value) || !kv.Value.Equivalent(value) {
                    return false
                }
            }
            return true
        }

        internal func Push(set HashSet[int32]) {
            Stack.Add(Value(set))
        }

        internal func PushEmpty() {
            Stack.Add(Value(HashSet[int32]()))
        }

        internal func PopValue() Value {
            if Stack.Count == 0 {
                return Value(HashSet[int32]())
            }
            let last = Stack.Count - 1
            let value = Stack[last]
            Stack.RemoveAt(last)
            return value
        }

        internal func Pop() HashSet[int32] -> Productions(PopValue())

        internal func Peek() HashSet[int32] {
            if Stack.Count == 0 {
                return HashSet[int32]()
            }
            return Productions(Stack[Stack.Count - 1])
        }

        private func Productions(value Value) HashSet[int32] {
            if let address = value.Address {
                if Slots.TryGetValue(address, out let stored) {
                    return HashSet[int32](stored.Prods)
                }
            }
            return HashSet[int32](value.Prods)
        }

        internal func Load(slot string, address bool) {
            if address {
                Stack.Add(Value(HashSet[int32](), slot))
            } else if Slots.TryGetValue(slot, out let value) {
                Stack.Add(value.Copy())
            } else {
                PushEmpty()
            }
        }

        internal func RemoveProdFromAllSlots(prod int32) {
            for item in Stack {
                let _ = item.Prods.Remove(prod)
            }
            let emptyKeys = List[string]()
            for kv in Slots {
                let _ = kv.Value.Prods.Remove(prod)
                if kv.Value.Prods.Count == 0 && kv.Value.Address == nil {
                    emptyKeys.Add(kv.Key)
                }
            }
            for key in emptyKeys {
                let _ = Slots.Remove(key)
            }
        }

        internal func IsProdAliasedOutsideSlot(prod int32, excludedSlot string) bool {
            for item in Stack {
                if item.Prods.Contains(prod) {
                    return true
                }
            }
            for kv in Slots {
                if kv.Key != excludedSlot && kv.Value.Prods.Contains(prod) {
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
    private var exceeded bool = false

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

    internal func Analyze(body DecodedMethodBody, flow IlExceptionFlow, awaits CompilerAwaits, violations List[AsyncFinding]) {
        let ins = body.Instructions
        let count = ins.Length
        if count == 0 {
            return
        }

        // Identify all tracked Task / ValueTask / OwnedTaskHandle production instructions first.
        let prodTargets = Dictionary[int32, CallTarget]()
        let callInfos = [count]CallInfo?
        var unresolvedIndirectCall = false
        for i in 0 ... count {
            let inst = ins[i]
            if !inst.IsCall && inst.OpCode != ILOpCode.Calli {
                continue
            }
            let info = typeNames.ResolveCallInfo(inst.OpCode, inst.Token)
            callInfos[i] = info
            if info == nil {
                unresolvedIndirectCall = unresolvedIndirectCall || inst.OpCode == ILOpCode.Calli
                continue
            }
            if IsTrackedProduction(inst.OpCode, info) {
                prodTargets[i] = info.Target
            }
        }

        if prodTargets.Count == 0 && !unresolvedIndirectCall {
            return
        }

        let offsetToIndex = flow.Offsets

        let inStates = [count]List[FlowState]?
        let queue = Queue[(int32, FlowState)]()
        let builderHandlers = HashSet[int32]()

        let unconsumed = HashSet[int32]()
        let overwrittenProds = HashSet[int32]()
        let uncertainCleanup = HashSet[int32]()
        let uncertainFilters = HashSet[int32]()
        let uncertainIndirectCalls = HashSet[int32]()
        SeedState(0, FlowState(), inStates, queue, unconsumed)
        for region in body.ExceptionRegions {
            if IsBuilderExceptionHandler(region, ins, callInfos, offsetToIndex) {
                let _ = builderHandlers.Add(region.HandlerOffset)
            }
        }

        while queue.Count > 0 {
            let (i, snapshot) = queue.Dequeue()
            let inst = ins[i]
            if flow.FilterOffsets.Contains(inst.Offset) {
                let _ = uncertainFilters.Add(inst.Offset)
            }
            let state = snapshot.Clone()
            let op = inst.OpCode
            let callInfo = callInfos[i]
            let awaiterHandoff = awaits.Continuations.ContainsKey(i) || IsFrameworkAwaiterHandoff(callInfo)
            let mayWriteArguments = (inst.IsCall || op == ILOpCode.Calli) && !awaiterHandoff
            let blockWrite = op == ILOpCode.Cpblk || op == ILOpCode.Initblk
            if mayWriteArguments {
                InvalidateCallAddresses(state, callInfo, op == ILOpCode.Calli)
            }
            if blockWrite {
                let size = state.Stack.Count
                InvalidateAddress(state, if size >= 3 { state.Stack[size - 3].Address } else { nil })
            }
            if op == ILOpCode.Calli && callInfos[i] == nil {
                let _ = uncertainIndirectCalls.Add(inst.Offset)
            }
            let explicitThrow = op == ILOpCode.Throw || op == ILOpCode.Rethrow
            if flow.MayThrow(inst) && !IsCompilerStorage(inst) {
                // A call or block write may overwrite a slot before throwing.
                let fault = if mayWriteArguments || blockWrite { state } else { snapshot }
                for route in flow.Raise(inst.Offset, flow.ThrownType(i), explicitThrow, builderHandlers) {
                    let (exitsCleanup, staysInCleanup) = flow.CleanupExit(inst.Offset, route)
                    if exitsCleanup && staysInCleanup && snapshot.Unwind.Length > 0 {
                        let _ = uncertainCleanup.Add(inst.Offset)
                    }
                    let tail = if !exitsCleanup && staysInCleanup { snapshot.Unwind } else { Array.Empty[IlDestination]() }
                    // Dispatch can throw before the callee accepts its operands.
                    Follow(fault, route, tail, flow, inStates, queue, unconsumed)
                }
            }
            if explicitThrow {
                continue
            }
            let nullComparison = if IsBooleanBranch(op) && IsLinearNullComparison(ins, i - 1, flow.Entries) {
                state.Peek()
            } else {
                HashSet[int32]()
            }
            if IsLinearNullComparison(ins, i, flow.Entries) {
                let _ = state.Pop()
                let compared = state.PopValue().Prods
                state.Push(compared)
            } else {
                StepInstruction(i, inst, callInfo, awaiterHandoff, prodTargets, state, unconsumed, overwrittenProds)
            }

            if awaits.Continuations.TryGetValue(i, out let continuation) {
                let resume = FlowState()
                resume.Unwind = state.Unwind
                resume.Pending.UnionWith(state.Pending)
                for kv in state.Slots {
                    if kv.Key.StartsWith("F:", StringComparison.Ordinal) {
                        resume.Slots[kv.Key] = kv.Value
                    }
                }
                SeedState(continuation, resume, inStates, queue, unconsumed)
                continue
            }
            if op == ILOpCode.Endfinally || op == ILOpCode.Endfilter {
                if state.Unwind.Length > 0 {
                    Follow(state, state.Unwind, Array.Empty[IlDestination](), flow, inStates, queue, unconsumed)
                }
                continue
            }
            if op == ILOpCode.Ret || op == ILOpCode.Jmp {
                unconsumed.UnionWith(state.Pending)
                continue
            }

            if op == ILOpCode.Leave || op == ILOpCode.Leave_s {
                Follow(state, flow.Leave(inst.Offset, inst.BranchTarget), state.Unwind, flow, inStates, queue, unconsumed)
                continue
            }

            if op == ILOpCode.Br || op == ILOpCode.Br_s {
                if offsetToIndex.TryGetValue(inst.BranchTarget, out let targetIdx) {
                    SeedState(targetIdx, state, inStates, queue, unconsumed)
                }
                continue
            }

            if op == ILOpCode.Switch {
                for targetOffset in inst.SwitchTargets {
                    if offsetToIndex.TryGetValue(targetOffset, out let targetIdx) {
                        SeedState(targetIdx, state, inStates, queue, unconsumed)
                    }
                }
                if i + 1 < count {
                    SeedState(i + 1, state, inStates, queue, unconsumed)
                }
                continue
            }

            if inst.BranchTarget >= 0 {
                let branchOnTrue = op == ILOpCode.Brtrue || op == ILOpCode.Brtrue_s
                let nullPath = StateWithoutNullProductions(state, nullComparison)
                if offsetToIndex.TryGetValue(inst.BranchTarget, out let targetIdx) {
                    SeedState(targetIdx, if branchOnTrue { nullPath } else { state }, inStates, queue, unconsumed)
                }
                if i + 1 < count {
                    SeedState(i + 1, if branchOnTrue { state } else { nullPath }, inStates, queue, unconsumed)
                }
                continue
            }

            if i + 1 < count {
                SeedState(i + 1, state, inStates, queue, unconsumed)
            }
        }

        let orderedProds = List[int32](prodTargets.Keys)
        orderedProds.Sort()
        for prodIdx in orderedProds {
            let target = prodTargets[prodIdx]
            let offset = ins[prodIdx].Offset
            if overwrittenProds.Contains(prodIdx) {
                violations.Add(AsyncFinding(
                    "DiscardedTask: $siteKey overwrites unconsumed ${target.DeclaringType}::${target.MethodName} at IL_${offset:X4}",
                    "overwrites", offset
                ))
            } else if unconsumed.Contains(prodIdx) {
                violations.Add(AsyncFinding(
                    "DiscardedTask: $siteKey discards ${target.DeclaringType}::${target.MethodName} at IL_${offset:X4}",
                    "discards", offset
                ))
            }
        }
        if exceeded {
            violations.Add(AsyncFinding("DiscardedTask: $siteKey exceeded the task-path analysis limit", "path-limit"))
        }
        for offset in uncertainCleanup {
            violations.Add(AsyncFinding("DiscardedTask: $siteKey cannot prove task ownership after nested exceptional cleanup at IL_${offset:X4}", "nested-cleanup", offset))
        }
        for offset in uncertainFilters {
            violations.Add(AsyncFinding("DiscardedTask: $siteKey cannot prove task ownership after exception filter rejection at IL_${offset:X4}", "filter-rejection", offset))
        }
        for offset in uncertainIndirectCalls {
            violations.Add(AsyncFinding("DiscardedTask: $siteKey cannot prove task ownership at indirect call at IL_${offset:X4}", "indirect-call", offset))
        }
    }

    private func StepInstruction(
        index int32,
        inst ILInstruction,
        callInfo CallInfo?,
        awaiterHandoff bool,
        prodTargets Dictionary[int32, CallTarget],
        state FlowState,
        unconsumed HashSet[int32],
        overwrittenProds HashSet[int32]
    ) {
        let op = inst.OpCode

        if inst.IsCall || op == ILOpCode.Calli {
            if let info = callInfo {
                if op == ILOpCode.Call && IsInPlaceValueTaskConstructor(info) {
                    let incoming = state.PopValue()
                    StoreIndirect(state.PopValue(), incoming, state, overwrittenProds)
                    return
                }
                if op == ILOpCode.Calli {
                    let _ = state.Pop()
                }
                let forwards = op != ILOpCode.Calli && info.HasReceiver && ForwardsTask(info.Target)
                let observes = op != ILOpCode.Calli && info.HasReceiver && ObservesTask(info.Target)
                var forwarded HashSet[int32]? = nil
                for operand in 0 ... info.PopCount {
                    if !awaiterHandoff && (info.ByRefParameterFromTop(operand) != nil ||
                       (op == ILOpCode.Calli && state.Stack.Count > 0 && state.Stack[state.Stack.Count - 1].Address != nil)) {
                        let _ = state.PopValue()
                        continue
                    }
                    let values = state.Pop()
                    if operand == info.PopCount - 1 && (forwards || observes) {
                        if forwards {
                            forwarded = values
                        }
                    } else {
                        MarkConsumed(values, state)
                    }
                }
                if forwarded != nil && forwarded.Count > 0 {
                    // The original task no longer discharges the result's obligation.
                    for production in forwarded {
                        state.RemoveProdFromAllSlots(production)
                    }
                    state.Push(forwarded)
                } else if prodTargets.ContainsKey(index) {
                    if !state.Pending.Add(index) {
                        let _ = overwrittenProds.Add(index)
                    }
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
                if state.Pending.Contains(prod) && !state.IsProdAliasedOutsideSlot(prod, "") {
                    let _ = unconsumed.Add(prod)
                }
            }
            return
        }

        if inst.IsLocalStore && inst.LocalOrArgIndex >= 0 {
            let value = state.PopValue()
            StoreSlot("L:${inst.LocalOrArgIndex}", value, state, overwrittenProds)
            return
        }

        if (inst.IsLocalLoad || inst.IsLocalAddressLoad) && inst.LocalOrArgIndex >= 0 {
            state.Load("L:${inst.LocalOrArgIndex}", inst.IsLocalAddressLoad)
            return
        }

        if op == ILOpCode.Starg || op == ILOpCode.Starg_s {
            StoreSlot("A:${inst.LocalOrArgIndex}", state.PopValue(), state, overwrittenProds)
            return
        }

        if op == ILOpCode.Ldarg_0 || op == ILOpCode.Ldarg_1 || op == ILOpCode.Ldarg_2 ||
           op == ILOpCode.Ldarg_3 || op == ILOpCode.Ldarg_s || op == ILOpCode.Ldarg ||
           op == ILOpCode.Ldarga_s || op == ILOpCode.Ldarga {
            state.Load("A:${inst.LocalOrArgIndex}", op == ILOpCode.Ldarga || op == ILOpCode.Ldarga_s)
            return
        }

        if op == ILOpCode.Stfld {
            let value = state.PopValue()
            let receiver = state.PopValue()
            if let field = typeNames.ResolveFieldTarget(inst.Token) {
                if isMoveNext && field.OwnerType == rawTypeName {
                    StoreSlot("F:${field.FieldName}", value, state, overwrittenProds)
                    return
                }
                if field.OwnerIsReferenceType && receiver.Address == nil {
                    MarkConsumed(value.Prods, state)
                    return
                }
            }
            if receiver.Address != nil {
                InvalidateAddress(state, receiver.Address)
            }
            return
        }

        if op == ILOpCode.Ldfld || op == ILOpCode.Ldflda {
            let _ = state.Pop()
            if let field = typeNames.ResolveFieldTarget(inst.Token) {
                if isMoveNext && field.OwnerType == rawTypeName {
                    state.Load("F:${field.FieldName}", op == ILOpCode.Ldflda)
                    return
                }
            }
            state.PushEmpty()
            return
        }

        if op == ILOpCode.Dup {
            if state.Stack.Count == 0 {
                state.PushEmpty()
            } else {
                state.Stack.Add(state.Stack[state.Stack.Count - 1].Copy())
            }
            return
        }

        if op == ILOpCode.Ldsflda {
            state.Stack.Add(Value(HashSet[int32](), StaticAddress))
            return
        }

        if op == ILOpCode.Ldind_ref || op == ILOpCode.Ldobj {
            state.Push(state.Pop())
            return
        }

        if op == ILOpCode.Isinst {
            // A failed type test can produce null even when its operand is a live task.
            let _ = state.Pop()
            state.PushEmpty()
            return
        }

        if op == ILOpCode.Box || op == ILOpCode.Castclass ||
           op == ILOpCode.Unbox || op == ILOpCode.Unbox_any {
            let v = state.Pop()
            state.Push(v)
            return
        }

        if op == ILOpCode.Ret {
            if state.Stack.Count > 0 {
                MarkConsumed(state.PopValue().Prods, state)
            }
            return
        }

        if op == ILOpCode.Stsfld {
            MarkConsumed(state.PopValue().Prods, state)
            return
        }

        if op == ILOpCode.Stind_ref || op == ILOpCode.Stind_i1 || op == ILOpCode.Stind_i2 ||
           op == ILOpCode.Stind_i4 || op == ILOpCode.Stind_i8 || op == ILOpCode.Stind_r4 ||
           op == ILOpCode.Stind_r8 || op == ILOpCode.Stind_i || op == ILOpCode.Stobj {
            let incoming = state.PopValue()
            StoreIndirect(state.PopValue(), incoming, state, overwrittenProds)
            return
        }

        if op == ILOpCode.Initobj {
            StoreIndirect(state.PopValue(), Value(HashSet[int32]()), state, overwrittenProds)
            return
        }

        if op == ILOpCode.Cpobj {
            let incoming = Value(state.Pop())
            StoreIndirect(state.PopValue(), incoming, state, overwrittenProds)
            return
        }

        if op == ILOpCode.Stelem || op == ILOpCode.Stelem_ref || op == ILOpCode.Stelem_i ||
           op == ILOpCode.Stelem_i1 || op == ILOpCode.Stelem_i2 || op == ILOpCode.Stelem_i4 ||
           op == ILOpCode.Stelem_i8 || op == ILOpCode.Stelem_r4 || op == ILOpCode.Stelem_r8 {
            MarkConsumed(state.Pop(), state)
            let _ = state.Pop()
            let _ = state.Pop()
            return
        }

        // Remaining standard CIL stack effects.
        switch op {
            case ILOpCode.Nop or ILOpCode.Break or ILOpCode.Br or ILOpCode.Br_s or
                 ILOpCode.Leave or ILOpCode.Leave_s or ILOpCode.Endfinally or ILOpCode.Rethrow or
                 ILOpCode.Volatile or ILOpCode.Tail or ILOpCode.Unaligned or
                 ILOpCode.Constrained or ILOpCode.Readonly {
            }
            case ILOpCode.Ldnull or ILOpCode.Ldc_i4_m1 or
                 ILOpCode.Ldc_i4_0 or ILOpCode.Ldc_i4_1 or ILOpCode.Ldc_i4_2 or ILOpCode.Ldc_i4_3 or
                 ILOpCode.Ldc_i4_4 or ILOpCode.Ldc_i4_5 or ILOpCode.Ldc_i4_6 or ILOpCode.Ldc_i4_7 or ILOpCode.Ldc_i4_8 or
                 ILOpCode.Ldc_i4_s or ILOpCode.Ldc_i4 or ILOpCode.Ldc_i8 or ILOpCode.Ldc_r4 or ILOpCode.Ldc_r8 or
                 ILOpCode.Ldsfld or ILOpCode.Ldstr or ILOpCode.Ldtoken or
                 ILOpCode.Ldftn or ILOpCode.Arglist or ILOpCode.Sizeof {
                state.PushEmpty()
            }
            case ILOpCode.Brfalse or ILOpCode.Brfalse_s or ILOpCode.Brtrue or ILOpCode.Brtrue_s or
                 ILOpCode.Switch or ILOpCode.Throw or ILOpCode.Endfilter {
                let _ = state.Pop()
            }
            case ILOpCode.Beq or ILOpCode.Beq_s or ILOpCode.Bge or ILOpCode.Bge_s or
                 ILOpCode.Bgt or ILOpCode.Bgt_s or ILOpCode.Ble or ILOpCode.Ble_s or
                 ILOpCode.Blt or ILOpCode.Blt_s or ILOpCode.Bne_un or ILOpCode.Bne_un_s or
                 ILOpCode.Bge_un or ILOpCode.Bge_un_s or ILOpCode.Bgt_un or ILOpCode.Bgt_un_s or
                 ILOpCode.Ble_un or ILOpCode.Ble_un_s or ILOpCode.Blt_un or ILOpCode.Blt_un_s {
                let _ = state.Pop()
                let _ = state.Pop()
            }
            case ILOpCode.Cpblk or ILOpCode.Initblk {
                let _ = state.PopValue()
                let _ = state.PopValue()
                let _ = state.PopValue()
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

    private func InvalidateCallAddresses(state FlowState, info CallInfo?, indirect bool) {
        let stackCount = state.Stack.Count
        let pointer = if indirect { 1 } else { 0 }
        let count = if info != nil { Math.Min(info.PopCount, Math.Max(0, stackCount - pointer)) } else { stackCount }
        for operand in 0 ... count {
            let address = state.Stack[stackCount - 1 - operand - (if info != nil { pointer } else { 0 })].Address
            let byRef = info != nil && info.ByRefParameterFromTop(operand) != nil
            if byRef || (address != nil && (info == nil || indirect)) {
                InvalidateAddress(state, address)
            }
        }
    }

    private func InvalidateAddress(state FlowState, address string?) {
        if address == nil {
            state.Slots.Clear()
        } else {
            let _ = state.Slots.Remove(address)
        }
    }

    private func StoreIndirect(
        destination Value,
        incoming Value,
        state FlowState,
        overwrittenProds HashSet[int32]
    ) {
        if let slot = destination.Address {
            if slot == StaticAddress {
                MarkConsumed(incoming.Prods, state)
            } else {
                StoreSlot(slot, incoming, state, overwrittenProds)
            }
        } else {
            // An unproven address may overwrite a tracked slot, but does not transfer ownership.
            state.Slots.Clear()
        }
    }

    private func StoreSlot(
        slotKey string,
        incoming Value,
        state FlowState,
        overwrittenProds HashSet[int32]
    ) {
        if state.Slots.TryGetValue(slotKey, out let existing) {
            for oldProd in existing.Prods {
                if !incoming.Prods.Contains(oldProd) && !state.IsProdAliasedOutsideSlot(oldProd, slotKey) {
                    let _ = overwrittenProds.Add(oldProd)
                }
            }
        }
        if incoming.Prods.Count > 0 || incoming.Address != nil {
            state.Slots[slotKey] = incoming.Copy()
        } else {
            let _ = state.Slots.Remove(slotKey)
        }
    }

    private func MarkConsumed(values HashSet[int32], state FlowState) {
        for prod in values {
            let _ = state.Pending.Remove(prod)
            state.RemoveProdFromAllSlots(prod)
        }
    }

    private func StateWithoutNullProductions(state FlowState, nullComparison HashSet[int32]) FlowState {
        if nullComparison.Count == 0 {
            return state
        }
        let nullPath = state.Clone()
        MarkConsumed(nullComparison, nullPath)
        return nullPath
    }

    private func IsBooleanBranch(op ILOpCode) bool ->
        op == ILOpCode.Brfalse || op == ILOpCode.Brfalse_s || op == ILOpCode.Brtrue || op == ILOpCode.Brtrue_s

    private func IsLinearNullComparison(ins []ILInstruction, compare int32, entries HashSet[int32]) bool ->
        compare > 0 && compare + 1 < ins.Length &&
        ins[compare - 1].OpCode == ILOpCode.Ldnull && ins[compare].OpCode == ILOpCode.Ceq &&
        IsBooleanBranch(ins[compare + 1].OpCode) &&
        !entries.Contains(ins[compare].Offset) && !entries.Contains(ins[compare + 1].Offset)

    private func IsCompilerStorage(inst ILInstruction) bool {
        // G# accesses fields of its inaccessible generated machine through MoveNext's non-null this.
        return isMoveNext && rawTypeName.Contains("+<", StringComparison.Ordinal) &&
               (inst.OpCode == ILOpCode.Ldfld || inst.OpCode == ILOpCode.Ldflda || inst.OpCode == ILOpCode.Stfld) &&
               typeNames.ResolveFieldTarget(inst.Token)?.OwnerType == rawTypeName
    }

    private func Follow(
        state FlowState, route []IlDestination, tail []IlDestination, flow IlExceptionFlow,
        inStates []List[FlowState]?, queue Queue[(int32, FlowState)], unconsumed HashSet[int32]
    ) {
        let first = route[0]
        if first.Index < 0 {
            unconsumed.UnionWith(state.Pending)
            return
        }
        if route.Length + tail.Length >= MaxPathsPerInstruction {
            exceeded = true
            return
        }
        let transferred = state.Clone()
        transferred.Unwind = flow.ContinueRoute(route, tail)
        transferred.Stack.Clear()
        if first.HasException {
            transferred.PushEmpty()
        }
        SeedState(first.Index, transferred, inStates, queue, unconsumed)
    }

    private func IsBuilderExceptionHandler(
        region ExceptionRegion, ins []ILInstruction, calls []CallInfo?, offsets Dictionary[int32, int32]
    ) bool {
        if !isMoveNext || region.Kind != ExceptionRegionKind.Catch {
            return false
        }
        for i in offsets[region.HandlerOffset] ... ins.Length {
            if ins[i].Offset >= region.HandlerOffset + region.HandlerLength {
                break
            }
            if let call = calls[i] {
                let target = call.Target
                if i >= 3 && ins[i - 1].IsLocalLoad &&
                   ins[i - 2].OpCode == ILOpCode.Ldflda && ins[i - 3].OpCode == ILOpCode.Ldarg_0 &&
                   IsBuilderField(ins[i - 2].Token) &&
                   target.MethodName == "SetException" &&
                   target.DeclaringType.StartsWith("System.Runtime.CompilerServices.Async", StringComparison.Ordinal) &&
                   target.DeclaringType.Contains("MethodBuilder", StringComparison.Ordinal) {
                    return true
                }
            }
        }
        return false
    }

    private func IsBuilderField(token EntityHandle) bool {
        if let field = typeNames.ResolveFieldTarget(token) {
            return field.OwnerType == rawTypeName && field.FieldName == "<>t__builder"
        }
        return false
    }

    private func SeedState(
        index int32,
        candidate FlowState,
        inStates []List[FlowState]?,
        queue Queue[(int32, FlowState)],
        unconsumed HashSet[int32]
    ) {
        if inStates[index] == nil {
            inStates[index] = List[FlowState]()
        }
        let existing = inStates[index]!!
        for state in existing {
            if state.Equivalent(candidate) {
                return
            }
        }
        if existing.Count >= MaxPathsPerInstruction {
            exceeded = true
            unconsumed.UnionWith(candidate.Pending)
            return
        }
        existing.Add(candidate)
        queue.Enqueue((index, candidate))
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

    private func IsInPlaceValueTaskConstructor(info CallInfo) bool {
        let target = info.Target
        let argument = info.ParameterFromTop(0)?.Name
        return info.HasReceiver && info.PopCount == 2 && !info.PushesResult && target.MethodName == ".ctor" &&
               ((target.DeclaringType == "System.Threading.Tasks.ValueTask" && argument == "System.Threading.Tasks.Task") ||
                (target.DeclaringType == "System.Threading.Tasks.ValueTask`1" && argument == "System.Threading.Tasks.Task`1"))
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

    private func IsFrameworkTask(typeName string) bool ->
        typeName == "System.Threading.Tasks.Task" || typeName == "System.Threading.Tasks.Task`1" ||
        typeName == "System.Threading.Tasks.ValueTask" || typeName == "System.Threading.Tasks.ValueTask`1"

    private func ForwardsTask(target CallTarget) bool {
        let name = target.MethodName
        if IsOwnedTaskHandle(target.DeclaringType) {
            return name == "get_Completion"
        }
        if IsFrameworkTask(target.DeclaringType) {
            return name == "ConfigureAwait" || name == "AsTask" || name == "GetAwaiter"
        }
        return name == "GetAwaiter" && (target.DeclaringType == "System.Runtime.CompilerServices.ConfiguredTaskAwaitable" ||
            target.DeclaringType == "System.Runtime.CompilerServices.ConfiguredTaskAwaitable`1" ||
            target.DeclaringType == "System.Runtime.CompilerServices.ConfiguredValueTaskAwaitable" ||
            target.DeclaringType == "System.Runtime.CompilerServices.ConfiguredValueTaskAwaitable`1")
    }

    private func ObservesTask(target CallTarget) bool {
        if target.MethodName == "Start" &&
           (target.DeclaringType == "System.Threading.Tasks.Task" || target.DeclaringType == "System.Threading.Tasks.Task`1") {
            return true
        }
        if IsFrameworkTask(target.DeclaringType) && target.MethodName == "WaitAsync" {
            // The new wait is tracked independently; the receiver can outlive it.
            return true
        }
        if !target.MethodName.StartsWith("get_", StringComparison.Ordinal) {
            return false
        }
        return IsFrameworkTask(target.DeclaringType) || IsOwnedTaskHandle(target.DeclaringType) || IsFrameworkAwaiter(target.DeclaringType)
    }

    private func IsFrameworkAwaiterHandoff(info CallInfo?) bool {
        if info == nil || !info.HasReceiver || info.PopCount != 3 ||
           (info.Target.MethodName != "AwaitOnCompleted" && info.Target.MethodName != "AwaitUnsafeOnCompleted") ||
           info.ByRefParameterFromTop(0) == nil {
            return false
        }
        let builder = info.Target.DeclaringType
        let awaiter = info.ByRefParameterFromTop(1)
        // The framework builder registers a continuation with the framework awaiter.
        return awaiter != nil && IsFrameworkAwaiter(awaiter.Name) &&
               (builder == "System.Runtime.CompilerServices.AsyncTaskMethodBuilder" ||
                builder == "System.Runtime.CompilerServices.AsyncTaskMethodBuilder`1" ||
                builder == "System.Runtime.CompilerServices.AsyncValueTaskMethodBuilder" ||
                builder == "System.Runtime.CompilerServices.AsyncValueTaskMethodBuilder`1")
    }

    private func IsFrameworkAwaiter(typeName string) bool {
        return switch typeName {
            case "System.Runtime.CompilerServices.TaskAwaiter" or
                 "System.Runtime.CompilerServices.TaskAwaiter`1" or
                 "System.Runtime.CompilerServices.ValueTaskAwaiter" or
                 "System.Runtime.CompilerServices.ValueTaskAwaiter`1" or
                 "System.Runtime.CompilerServices.ConfiguredTaskAwaitable+ConfiguredTaskAwaiter" or
                 "System.Runtime.CompilerServices.ConfiguredTaskAwaitable`1+ConfiguredTaskAwaiter" or
                 "System.Runtime.CompilerServices.ConfiguredValueTaskAwaitable+ConfiguredValueTaskAwaiter" or
                 "System.Runtime.CompilerServices.ConfiguredValueTaskAwaitable`1+ConfiguredValueTaskAwaiter": true
            default: false
        }
    }

    private func IsOwnedTaskHandle(typeName string) bool ->
        typeName == "Galaxy.Base.Concurrency.OwnedTaskHandle" || typeName == "Galaxy.Base.Concurrency.OwnedTaskHandle`1"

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
        if target.MethodName == "get_Completion" && IsOwnedTaskHandle(target.DeclaringType) {
            return true
        }
        return false
    }
}
