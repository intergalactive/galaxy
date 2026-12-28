package Galaxy.Architecture.Tests

import Galaxy.Architecture.Metadata
import System
import System.Collections.Generic
import System.Reflection.Metadata

internal class SyncLockAnalyzer {
    private const MaxStatesPerInstruction int32 = 128
    private const OverflowDepth int32 = 17

    private data class LockCall(Family string, Receiver string?, Acquire bool, TryAcquire bool, Guard string?)

    private class State {
        internal let Holds Dictionary[string, int32]
        internal let Guards Dictionary[string, bool]
        internal let Unwind []IlDestination

        internal init() {
            Holds = Dictionary[string, int32](StringComparer.Ordinal)
            Guards = Dictionary[string, bool](StringComparer.Ordinal)
            Unwind = Array.Empty[IlDestination]()
        }

        internal init(prior State, unwind []IlDestination) {
            Holds = Dictionary[string, int32](prior.Holds, StringComparer.Ordinal)
            Guards = Dictionary[string, bool](prior.Guards, StringComparer.Ordinal)
            Unwind = unwind
        }

        internal func Equivalent(other State) bool {
            if Holds.Count != other.Holds.Count || Guards.Count != other.Guards.Count || Unwind.Length != other.Unwind.Length {
                return false
            }
            for h in Holds {
                if !other.Holds.TryGetValue(h.Key, out let depth) || depth != h.Value {
                    return false
                }
            }
            for g in Guards {
                if !other.Guards.TryGetValue(g.Key, out let value) || value != g.Value {
                    return false
                }
            }
            for i in 0 ... Unwind.Length {
                if Unwind[i].Index != other.Unwind[i].Index || Unwind[i].HasException != other.Unwind[i].HasException {
                    return false
                }
            }
            return true
        }
    }

    private let names UninstantiatedTypeNames
    private let siteKey string
    private let machine string
    private let writes Dictionary[string, int32] = Dictionary[string, int32](StringComparer.Ordinal)
    private let unstable HashSet[string] = HashSet[string](StringComparer.Ordinal)
    private let aliasedGuards HashSet[string] = HashSet[string](StringComparer.Ordinal)
    private let aliasedScopes HashSet[string] = HashSet[string](StringComparer.Ordinal)
    private let scopeReceivers Dictionary[string, string] = Dictionary[string, string](StringComparer.Ordinal)
    private let branchTargets HashSet[int32] = HashSet[int32]()
    private let seen Dictionary[int32, List[State]] = Dictionary[int32, List[State]]()
    private let queue Queue[(int32, State)] = Queue[(int32, State)]()
    private var exceeded bool = false
    private var hasIndirectStore bool = false

    internal init(names UninstantiatedTypeNames, siteKey string, machine string) {
        this.names = names
        this.siteKey = siteKey
        this.machine = machine
    }

    internal func Analyze(body DecodedMethodBody, flow IlExceptionFlow, violations List[AsyncFinding]) {
        let ins = body.Instructions
        let offsets = flow.Offsets
        let ignored = HashSet[int32]()
        branchTargets.UnionWith(flow.Entries)
        let calls = [ins.Length]LockCall?
        let suspensions = HashSet[int32]()
        let opaqueByRefCalls = HashSet[int32]()
        let acquisitionGuardAddresses = HashSet[int32]()
        var anyAcquire = false
        for i in 0 ... ins.Length {
            if let storage = WrittenStorage(ins[i]) {
                let _ = writes.TryGetValue(storage, out let previous)
                writes[storage] = previous + 1
            }
            if let storage = AddressedStorage(ins[i]) {
                let _ = unstable.Add(storage)
                if ins[i].IsLocalAddressLoad && !IsScopeDisposeAddress(ins, i) {
                    let _ = aliasedScopes.Add(storage)
                }
            }
            hasIndirectStore = hasIndirectStore || IsIndirectStore(ins[i].OpCode)
        }
        for i in 0 ... ins.Length {
            if ins[i].IsCall {
                if let info = names.ResolveCallInfo(ins[i].OpCode, ins[i].Token) {
                    let target = info.Target
                    if (target.MethodName == "AwaitUnsafeOnCompleted" || target.MethodName == "AwaitOnCompleted") &&
                       target.DeclaringType.StartsWith("System.Runtime.CompilerServices.", StringComparison.Ordinal) {
                        let _ = suspensions.Add(i)
                    }
                    if let call = ClassifyCall(ins, i, info) {
                        calls[i] = call
                        anyAcquire = anyAcquire || call.Acquire
                        let address = Previous(ins, i)
                        if IsKnownGuardAcquisition(target) && call.Guard != nil && address >= 0 &&
                           AddressedStorage(ins[address]) == call.Guard && !HasAlternateEntry(ins, address, i) {
                            let _ = acquisitionGuardAddresses.Add(address)
                        }
                    } else if target.Signature.Contains('&') {
                        let _ = opaqueByRefCalls.Add(i)
                    }
                } else {
                    let _ = opaqueByRefCalls.Add(i)
                }
            }
        }
        if !anyAcquire || suspensions.Count == 0 {
            return
        }
        for i in 0 ... ins.Length {
            if !acquisitionGuardAddresses.Contains(i) {
                if let storage = AddressedStorage(ins[i]) {
                    let _ = aliasedGuards.Add(storage)
                }
            }
        }

        let reported = HashSet[string](StringComparer.Ordinal)
        Enqueue(0, State())
        while queue.Count > 0 {
            let (i, input) = queue.Dequeue()
            let inst = ins[i]
            let op = inst.OpCode
            if flow.FilterOffsets.Contains(inst.Offset) && reported.Add("filter@${inst.Offset:X4}") {
                violations.Add(AsyncFinding("SyncLockAcrossAwait: $siteKey cannot prove lock safety after exception filter rejection at IL_${inst.Offset:X4}", "filter-rejection", inst.Offset))
            }
            if suspensions.Contains(i) {
                for held in input.Holds.Keys {
                    let family = held.Substring(0, held.IndexOf('|'))
                    if reported.Add("$family@${inst.Offset:X4}") {
                        violations.Add(AsyncFinding("SyncLockAcrossAwait: $siteKey holds $family across await suspension at IL_${inst.Offset:X4}", "holds:$family", inst.Offset))
                    }
                }
            }

            var canThrow = flow.MayThrow(inst) && !ProvenFieldAccess(ins, i, input)
            let state = State(input, input.Unwind)
            if opaqueByRefCalls.Contains(i) {
                state.Guards.Clear()
            }
            if let storage = WrittenStorage(inst) {
                InvalidateReceiver(state, storage)
                let _ = state.Guards.Remove(storage)
                let prev = Previous(ins, i)
                if prev >= 0 && !HasAlternateEntry(ins, prev, i) {
                    if ins[prev].OpCode == ILOpCode.Ldc_i4_0 {
                        SetGuard(state, storage, false)
                    } else if ins[prev].OpCode == ILOpCode.Ldc_i4_1 {
                        SetGuard(state, storage, true)
                    } else if input.Guards.TryGetValue("call:$prev", out let value) {
                        SetGuard(state, storage, value)
                    }
                }
            }
            if let call = calls[i] {
                let key = "${call.Family}|${call.Receiver ?? "?$i"}"
                if call.Acquire {
                    if call.TryAcquire && i + 1 < ins.Length {
                        let failed = State(input, input.Unwind)
                        SetGuard(failed, call.Guard, false)
                        Enqueue(i + 1, failed)
                    }
                    let _ = state.Holds.TryGetValue(key, out let depth)
                    state.Holds[key] = Math.Min(OverflowDepth, depth + 1)
                    SetGuard(state, call.Guard, true)
                } else if call.Receiver != nil && state.Holds.TryGetValue(key, out let depth) {
                    canThrow = false
                    if depth == 1 {
                        let _ = state.Holds.Remove(key)
                    } else if depth < OverflowDepth {
                        state.Holds[key] = depth - 1
                    }
                }
            }

            if canThrow {
                // A failed acquisition never owns the lock. Ref lockTaken is false on
                // throwing paths when initially false; otherwise the guard is unknown.
                let fault = State(input, input.Unwind)
                if opaqueByRefCalls.Contains(i) {
                    fault.Guards.Clear()
                }
                if let call = calls[i] {
                    if call.Acquire && call.Guard != nil {
                        if !fault.Guards.TryGetValue(call.Guard, out let value) || value {
                            let _ = fault.Guards.Remove(call.Guard)
                        }
                    }
                }
                for route in flow.Raise(inst.Offset, flow.ThrownType(i), true, ignored) {
                    let (exitsCleanup, staysInCleanup) = flow.CleanupExit(inst.Offset, route)
                    if exitsCleanup && staysInCleanup && input.Unwind.Length > 0 && reported.Add("cleanup@${inst.Offset:X4}") {
                        violations.Add(AsyncFinding("SyncLockAcrossAwait: $siteKey cannot prove lock safety after nested exceptional cleanup at IL_${inst.Offset:X4}", "nested-cleanup", inst.Offset))
                    }
                    let tail = if !exitsCleanup && staysInCleanup { input.Unwind } else { Array.Empty[IlDestination]() }
                    Follow(fault, route, tail, flow)
                }
            }

            if op == ILOpCode.Endfinally || op == ILOpCode.Endfilter {
                if state.Unwind.Length > 0 {
                    Follow(state, state.Unwind, Array.Empty[IlDestination](), flow)
                }
            } else if op == ILOpCode.Ret || op == ILOpCode.Throw || op == ILOpCode.Rethrow {
                continue
            } else if op == ILOpCode.Leave || op == ILOpCode.Leave_s {
                Follow(state, flow.Leave(inst.Offset, inst.BranchTarget), state.Unwind, flow)
            } else if op == ILOpCode.Br || op == ILOpCode.Br_s {
                Enqueue(offsets[inst.BranchTarget], state)
            } else if op == ILOpCode.Switch {
                for target in inst.SwitchTargets {
                    Enqueue(offsets[target], state)
                }
                FallThrough(i, ins.Length, state)
            } else if inst.BranchTarget >= 0 {
                let guardKey = if IsBooleanBranch(op) { BranchGuard(ins, calls, i) } else { nil }
                if guardKey != nil && state.Guards.TryGetValue(guardKey, out let taken) {
                    if taken == (op == ILOpCode.Brtrue || op == ILOpCode.Brtrue_s) {
                        Enqueue(offsets[inst.BranchTarget], state)
                    } else {
                        FallThrough(i, ins.Length, state)
                    }
                } else {
                    Enqueue(offsets[inst.BranchTarget], state)
                    FallThrough(i, ins.Length, state)
                }
            } else {
                FallThrough(i, ins.Length, state)
            }
        }
        if exceeded {
            violations.Add(AsyncFinding("SyncLockAcrossAwait: $siteKey exceeded the lock-path analysis limit", "path-limit"))
        }
    }

    private func Follow(state State, route []IlDestination, tail []IlDestination, flow IlExceptionFlow) {
        if route[0].Index < 0 {
            return
        }
        if route.Length + tail.Length >= MaxStatesPerInstruction {
            exceeded = true
            return
        }
        Enqueue(route[0].Index, State(state, flow.ContinueRoute(route, tail)))
    }

    private func Enqueue(index int32, state State) {
        if !seen.ContainsKey(index) {
            seen[index] = List[State]()
        }
        let states = seen[index]
        for prior in states {
            if prior.Equivalent(state) {
                return
            }
        }
        if states.Count == MaxStatesPerInstruction {
            exceeded = true
            return
        }
        states.Add(state)
        queue.Enqueue((index, state))
    }

    private func FallThrough(i int32, count int32, state State) {
        if i + 1 < count {
            Enqueue(i + 1, state)
        }
    }

    private func SetGuard(state State, guardKey string?, value bool) {
        if guardKey != nil && !aliasedGuards.Contains(guardKey) &&
           (!hasIndirectStore || guardKey.StartsWith("call:", StringComparison.Ordinal)) {
            state.Guards[guardKey] = value
        }
    }

    private func IsIndirectStore(op ILOpCode) bool ->
        op == ILOpCode.Stind_ref || op == ILOpCode.Stind_i || op == ILOpCode.Stind_i1 ||
        op == ILOpCode.Stind_i2 || op == ILOpCode.Stind_i4 || op == ILOpCode.Stind_i8 ||
        op == ILOpCode.Stind_r4 || op == ILOpCode.Stind_r8 || op == ILOpCode.Stobj ||
        op == ILOpCode.Cpobj || op == ILOpCode.Cpblk || op == ILOpCode.Initblk

    private func IsKnownGuardAcquisition(target CallTarget) bool ->
        (target.DeclaringType == "System.Threading.Monitor" || target.DeclaringType == "System.Threading.SpinLock") &&
        (target.MethodName == "Enter" || target.MethodName == "TryEnter") &&
        target.Signature.EndsWith("Boolean&):Void", StringComparison.Ordinal)

    private func ClassifyCall(ins []ILInstruction, i int32, info CallInfo) LockCall? {
        let t = info.Target
        let name = t.MethodName
        let family = switch t.DeclaringType {
            case "System.Threading.Monitor": "Monitor"
            case "System.Threading.SpinLock": "SpinLock"
            case "System.Threading.Lock" or "System.Threading.Lock+Scope": "System.Threading.Lock"
            case "System.Threading.ReaderWriterLockSlim": "ReaderWriterLockSlim"
            default: ""
        }
        if family.Length == 0 {
            return nil
        }
        let acquire = name.StartsWith("Enter", StringComparison.Ordinal) || name.StartsWith("TryEnter", StringComparison.Ordinal)
        let tryAcquire = name.StartsWith("TryEnter", StringComparison.Ordinal)
        if !acquire && !name.StartsWith("Exit", StringComparison.Ordinal) && name != "Dispose" {
            return nil
        }
        var mode = family
        if family == "ReaderWriterLockSlim" {
            if name.EndsWith("UpgradeableReadLock", StringComparison.Ordinal) {
                mode += "(UpgradeableRead)"
            } else if name.EndsWith("ReadLock", StringComparison.Ordinal) {
                mode += "(Read)"
            } else if name.EndsWith("WriteLock", StringComparison.Ordinal) {
                mode += "(Write)"
            } else {
                return nil
            }
        }

        var cursor = Previous(ins, i)
        var guardKey string? = nil
        if acquire && t.Signature.Contains("Boolean&", StringComparison.Ordinal) && cursor >= 0 {
            guardKey = GuardStorage(ins[cursor])
        } else if tryAcquire && t.Signature.EndsWith("):Boolean", StringComparison.Ordinal) {
            guardKey = "call:$i"
        }
        for _ in 1 ... info.PopCount {
            let _ = ReadOperand(ins, ref cursor, false)
        }
        var receiver = ReadOperand(ins, ref cursor, true)
        let receiverStart = if cursor < 0 { 0 } else { cursor + 1 }
        if HasAlternateEntry(ins, receiverStart, i) {
            receiver = nil
        }
        if name == "EnterScope" && receiver != nil && i + 1 < ins.Length && ins[i + 1].IsLocalStore {
            let slot = Local(ins[i + 1])
            if writes[slot] == 1 && !aliasedScopes.Contains(slot) {
                scopeReceivers[slot] = receiver
            }
        } else if t.DeclaringType == "System.Threading.Lock+Scope" && name == "Dispose" {
            let address = Previous(ins, i)
            if address >= 0 && ins[address].IsLocalAddressLoad && receiver != nil &&
               scopeReceivers.TryGetValue(receiver, out let owner) {
                receiver = owner
            } else {
                receiver = nil
            }
        }
        return LockCall(mode, receiver, acquire, tryAcquire, guardKey)
    }

    private func IsScopeDisposeAddress(ins []ILInstruction, address int32) bool {
        var call = address + 1
        while call < ins.Length && ins[call].OpCode == ILOpCode.Nop {
            call += 1
        }
        if call >= ins.Length || ins[call].OpCode != ILOpCode.Call || HasAlternateEntry(ins, address, call) {
            return false
        }
        if let info = names.ResolveCallInfo(ins[call].OpCode, ins[call].Token) {
            return info.HasReceiver && info.PopCount == 1 &&
                   info.Target.DeclaringType == "System.Threading.Lock+Scope" && info.Target.MethodName == "Dispose"
        }
        return false
    }

    private func BranchGuard(ins []ILInstruction, calls []LockCall?, index int32) string? {
        let prev = Previous(ins, index)
        if prev < 0 || HasAlternateEntry(ins, prev, index) {
            return nil
        }
        if let call = calls[prev] {
            if call.Guard == "call:$prev" {
                return call.Guard
            }
        }
        return GuardStorage(ins[prev])
    }

    private func GuardStorage(inst ILInstruction) string? {
        if inst.IsLocalLoad || inst.IsLocalAddressLoad {
            return Local(inst)
        }
        if inst.OpCode == ILOpCode.Ldfld || inst.OpCode == ILOpCode.Ldflda {
            let f = names.ResolveFieldTarget(inst.Token)
            if f != nil && f.OwnerType == machine {
                return f.FullKey()
            }
        }
        return nil
    }

    private func WrittenStorage(inst ILInstruction) string? {
        if inst.IsLocalStore {
            return Local(inst)
        }
        if inst.OpCode == ILOpCode.Stfld || inst.OpCode == ILOpCode.Stsfld {
            return names.ResolveFieldName(inst.Token)
        }
        return nil
    }

    private func AddressedStorage(inst ILInstruction) string? {
        if inst.IsLocalAddressLoad {
            return Local(inst)
        }
        if inst.OpCode == ILOpCode.Ldflda || inst.OpCode == ILOpCode.Ldsflda {
            return names.ResolveFieldName(inst.Token)
        }
        return nil
    }

    private func HasAlternateEntry(ins []ILInstruction, producer int32, consumer int32) bool {
        for i in producer + 1 ... consumer + 1 {
            if branchTargets.Contains(ins[i].Offset) {
                return true
            }
        }
        return false
    }

    private func InvalidateReceiver(state State, storage string) {
        for key in List[string](state.Holds.Keys) {
            let separator = key.IndexOf('|')
            let operands = key.Substring(separator + 1).Split('/')
            if Array.IndexOf(operands, storage) >= 0 {
                let lost = key.Substring(0, separator) + "|?rebound"
                let depth = state.Holds[key]
                let _ = state.Holds.Remove(key)
                let _ = state.Holds.TryGetValue(lost, out let previous)
                state.Holds[lost] = Math.Min(OverflowDepth, previous + depth)
            }
        }
    }

    // A held receiver proves the stable objects used to load it were non-null.
    private func ProvenFieldAccess(ins []ILInstruction, i int32, state State) bool {
        let op = ins[i].OpCode
        if op != ILOpCode.Ldfld && op != ILOpCode.Ldflda && op != ILOpCode.Stfld {
            return false
        }
        var cursor = Previous(ins, i)
        if op == ILOpCode.Stfld {
            let _ = ReadOperand(ins, ref cursor, false)
        }
        let root = ReadOperand(ins, ref cursor, true)
        if root == nil || HasAlternateEntry(ins, cursor + 1, i) {
            return false
        }
        if root == "this" {
            return true
        }
        for key in state.Holds.Keys {
            let receiver = key.Substring(key.IndexOf('|') + 1)
            if receiver == root || receiver.StartsWith("$root/", StringComparison.Ordinal) {
                return true
            }
        }
        return false
    }

    // Parse only straight-line loads. A writable/ambiguous receiver never credits a release.
    private func ReadOperand(ins []ILInstruction, ref cursor int32, prove bool) string? {
        if cursor < 0 {
            return nil
        }
        let i = cursor
        let inst = ins[i]
        let op = inst.OpCode
        cursor = Previous(ins, i)
        if inst.IsLocalLoad || inst.IsLocalAddressLoad {
            let key = Local(inst)
            if !prove || inst.IsLocalAddressLoad || !unstable.Contains(key) {
                return key
            }
            return nil
        }
        if op == ILOpCode.Ldfld || op == ILOpCode.Ldflda || op == ILOpCode.Ldsfld || op == ILOpCode.Ldsflda {
            let root = if op == ILOpCode.Ldfld || op == ILOpCode.Ldflda { ReadOperand(ins, ref cursor, prove) } else { "static" }
            let f = names.ResolveFieldTarget(inst.Token)
            if root == nil || f == nil {
                return nil
            }
            let key = f.FullKey()
            if !prove || op == ILOpCode.Ldflda || op == ILOpCode.Ldsflda || names.IsReadOnlyField(f) ||
               (f.OwnerType == machine && !unstable.Contains(key)) {
                return "$root/$key"
            }
            return nil
        }
        if op == ILOpCode.Ldarg_0 {
            return "this"
        }
        if !prove && (op == ILOpCode.Ldc_i4 || op == ILOpCode.Ldc_i4_s ||
           (op >= ILOpCode.Ldc_i4_m1 && op <= ILOpCode.Ldc_i4_8) || op == ILOpCode.Ldnull) {
            return "literal"
        }
        cursor = -1
        return nil
    }

    private func Local(inst ILInstruction) string -> "local:${inst.LocalOrArgIndex}"

    private func Previous(ins []ILInstruction, index int32) int32 {
        var i = index - 1
        while i >= 0 && ins[i].OpCode == ILOpCode.Nop {
            i -= 1
        }
        return i
    }

    private func IsBooleanBranch(op ILOpCode) bool ->
        op == ILOpCode.Brfalse || op == ILOpCode.Brfalse_s || op == ILOpCode.Brtrue || op == ILOpCode.Brtrue_s
}
