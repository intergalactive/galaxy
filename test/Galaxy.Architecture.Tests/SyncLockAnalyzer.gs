package Galaxy.Architecture.Tests

import Galaxy.Architecture.Metadata
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Reflection.Metadata

internal class SyncLockAnalyzer {
    private const LockFamilyCount int32 = 6
    private const ExactDepthLimit int32 = 16
    private const DepthOverflow int32 = 1000

    private let typeNames UninstantiatedTypeNames
    private let siteKey string

    internal init(typeNames UninstantiatedTypeNames, siteKey string) {
        this.typeNames = typeNames
        this.siteKey = siteKey
    }

    internal func Analyze(body DecodedMethodBody, violations List[string]) {
        let ins = body.Instructions
        let count = ins.Length
        if count == 0 {
            return
        }

        let offsetToIndex = Dictionary[int32, int32](count)
        for i in 0 ... count {
            offsetToIndex[ins[i].Offset] = i
        }

        let regions = body.ExceptionRegions
        let guardBranchFamily = BuildGuardBranches(ins)

        // Forward worklist dataflow over the full MoveNext() body.
        let inState = [count][]int32
        let visited = [count]bool
        let queue = Queue[int32]()
        inState[0] = [LockFamilyCount]int32
        visited[0] = true
        queue.Enqueue(0)

        let reported = HashSet[string](StringComparer.Ordinal)

        while queue.Count > 0 {
            let i = queue.Dequeue()
            let inst = ins[i]
            let state = CloneState(inState[i])

            if inst.IsCall {
                if let target = typeNames.ResolveCallTarget(inst.Token) {
                    if IsAsyncSuspension(target) {
                        for fam in 0 ... LockFamilyCount {
                            if state[fam] > 0 {
                                let famName = LockFamilyName(fam)
                                let key = "$famName@${inst.Offset:X4}"
                                if reported.Add(key) {
                                    violations.Add(
                                        "SyncLockAcrossAwait: $siteKey holds $famName across await suspension (${target.DeclaringType}::${target.MethodName}) at IL_${inst.Offset:X4}"
                                    )
                                }
                            }
                        }
                    }

                    let acqFam = ResolveLockAcquireFamily(target)
                    if acqFam >= 0 {
                        state[acqFam] = IncrementDepth(state[acqFam])
                    }
                    let relFam = ResolveLockReleaseFamily(target)
                    if relFam >= 0 {
                        state[relFam] = DecrementDepth(state[relFam])
                    }
                }
            }

            // Propagate exception edges into enclosing Catch/Filter handlers after running intervening Finally handlers.
            for region in regions {
                if region.Kind != ExceptionRegionKind.Catch && region.Kind != ExceptionRegionKind.Filter {
                    continue
                }
                if inst.Offset < region.TryOffset || inst.Offset >= region.TryOffset + region.TryLength {
                    continue
                }
                if offsetToIndex.TryGetValue(region.HandlerOffset, out let handlerIdx) {
                    if let catchState = RunExitedFinallyHandlers(inst.Offset, region.HandlerOffset, state, ins, offsetToIndex, regions, guardBranchFamily, 0) {
                        EnqueueState(handlerIdx, catchState, inState, visited, queue)
                    }
                }
            }

            let op = inst.OpCode
            if op == ILOpCode.Ret || op == ILOpCode.Throw || op == ILOpCode.Rethrow ||
               op == ILOpCode.Endfinally || op == ILOpCode.Endfilter {
                continue
            }

            if op == ILOpCode.Br || op == ILOpCode.Br_s {
                if offsetToIndex.TryGetValue(inst.BranchTarget, out let targetIdx) {
                    EnqueueState(targetIdx, state, inState, visited, queue)
                }
                continue
            }

            if op == ILOpCode.Leave || op == ILOpCode.Leave_s {
                if offsetToIndex.TryGetValue(inst.BranchTarget, out let targetIdx) {
                    if let afterFinally = RunExitedFinallyHandlers(inst.Offset, inst.BranchTarget, state, ins, offsetToIndex, regions, guardBranchFamily, 0) {
                        EnqueueState(targetIdx, afterFinally, inState, visited, queue)
                    }
                }
                continue
            }

            if op == ILOpCode.Switch {
                for targetOffset in inst.SwitchTargets {
                    if offsetToIndex.TryGetValue(targetOffset, out let targetIdx) {
                        EnqueueState(targetIdx, state, inState, visited, queue)
                    }
                }
                if i + 1 < count {
                    EnqueueState(i + 1, state, inState, visited, queue)
                }
                continue
            }

            if inst.BranchTarget >= 0 {
                let branchState = CloneState(state)
                let fallthroughState = CloneState(state)
                if guardBranchFamily.TryGetValue(i, out let fam) {
                    if IsZeroBranch(op) {
                        branchState[fam] = DecrementDepth(branchState[fam])
                    } else if IsNonZeroBranch(op) {
                        fallthroughState[fam] = DecrementDepth(fallthroughState[fam])
                    }
                }
                if offsetToIndex.TryGetValue(inst.BranchTarget, out let targetIdx) {
                    EnqueueState(targetIdx, branchState, inState, visited, queue)
                }
                if i + 1 < count {
                    EnqueueState(i + 1, fallthroughState, inState, visited, queue)
                }
                continue
            }

            if i + 1 < count {
                EnqueueState(i + 1, state, inState, visited, queue)
            }
        }
    }

    // Executes exited Finally handlers innermost-first using actual handler control flow
    // rather than assuming releases inside finally are unconditional or ignoring acquisitions.
    private func RunExitedFinallyHandlers(
        fromOffset int32,
        toOffset int32,
        entryState []int32,
        ins []ILInstruction,
        offsetToIndex Dictionary[int32, int32],
        regions ImmutableArray[ExceptionRegion],
        guardBranchFamily Dictionary[int32, int32],
        nestingDepth int32
    ) ([]int32)? {
        if nestingDepth > 8 {
            return CloneState(entryState)
        }
        let exited = List[ExceptionRegion]()
        for region in regions {
            if region.Kind != ExceptionRegionKind.Finally {
                continue
            }
            let tryStart = region.TryOffset
            let tryEnd = tryStart + region.TryLength
            if fromOffset >= tryStart && fromOffset < tryEnd && (toOffset < tryStart || toOffset >= tryEnd) {
                exited.Add(region)
            }
        }
        if exited.Count == 0 {
            return CloneState(entryState)
        }

        // Order innermost-first: smaller TryLength first, then later TryOffset.
        exited.Sort((a, b) -> {
            let cmp = a.TryLength.CompareTo(b.TryLength)
            if cmp != 0 {
                return cmp
            }
            return b.TryOffset.CompareTo(a.TryOffset)
        })

        var current []int32 = CloneState(entryState)
        for region in exited {
            if let next = SimulateFinallyRegion(region, current, ins, offsetToIndex, regions, guardBranchFamily, nestingDepth + 1) {
                current = next
            } else {
                return nil
            }
        }
        return current
    }

    private func SimulateFinallyRegion(
        region ExceptionRegion,
        entryState []int32,
        ins []ILInstruction,
        offsetToIndex Dictionary[int32, int32],
        regions ImmutableArray[ExceptionRegion],
        guardBranchFamily Dictionary[int32, int32],
        nestingDepth int32
    ) ([]int32)? {
        let hStart = region.HandlerOffset
        let hEnd = hStart + region.HandlerLength
        if !offsetToIndex.TryGetValue(hStart, out let startIdx) {
            return CloneState(entryState)
        }

        let count = ins.Length
        let localIn = Dictionary[int32, []int32]()
        let queue = Queue[int32]()
        localIn[startIdx] = CloneState(entryState)
        queue.Enqueue(startIdx)

        var exitState ([]int32)? = nil

        while queue.Count > 0 {
            let i = queue.Dequeue()
            let inst = ins[i]
            if inst.Offset < hStart || inst.Offset >= hEnd {
                continue
            }

            let state = CloneState(localIn[i])
            if inst.IsCall {
                if let target = typeNames.ResolveCallTarget(inst.Token) {
                    let acqFam = ResolveLockAcquireFamily(target)
                    if acqFam >= 0 {
                        state[acqFam] = IncrementDepth(state[acqFam])
                    }
                    let relFam = ResolveLockReleaseFamily(target)
                    if relFam >= 0 {
                        state[relFam] = DecrementDepth(state[relFam])
                    }
                }
            }

            let op = inst.OpCode
            if op == ILOpCode.Endfinally {
                if let merged = exitState {
                    for fam in 0 ... LockFamilyCount {
                        if state[fam] > merged[fam] {
                            merged[fam] = state[fam]
                        }
                    }
                } else {
                    exitState = CloneState(state)
                }
                continue
            }

            if op == ILOpCode.Ret || op == ILOpCode.Throw || op == ILOpCode.Rethrow || op == ILOpCode.Endfilter {
                continue
            }

            if op == ILOpCode.Br || op == ILOpCode.Br_s {
                if offsetToIndex.TryGetValue(inst.BranchTarget, out let targetIdx) &&
                   inst.BranchTarget >= hStart && inst.BranchTarget < hEnd {
                    EnqueueLocalState(targetIdx, state, localIn, queue)
                }
                continue
            }

            if op == ILOpCode.Leave || op == ILOpCode.Leave_s {
                if offsetToIndex.TryGetValue(inst.BranchTarget, out let targetIdx) &&
                   inst.BranchTarget >= hStart && inst.BranchTarget < hEnd {
                    if let afterNested = RunExitedFinallyHandlers(inst.Offset, inst.BranchTarget, state, ins, offsetToIndex, regions, guardBranchFamily, nestingDepth) {
                        EnqueueLocalState(targetIdx, afterNested, localIn, queue)
                    }
                }
                continue
            }

            if op == ILOpCode.Switch {
                for targetOffset in inst.SwitchTargets {
                    if offsetToIndex.TryGetValue(targetOffset, out let targetIdx) &&
                       targetOffset >= hStart && targetOffset < hEnd {
                        EnqueueLocalState(targetIdx, state, localIn, queue)
                    }
                }
                if i + 1 < count && ins[i + 1].Offset < hEnd {
                    EnqueueLocalState(i + 1, state, localIn, queue)
                }
                continue
            }

            if inst.BranchTarget >= 0 {
                let branchState = CloneState(state)
                let fallthroughState = CloneState(state)
                if guardBranchFamily.TryGetValue(i, out let fam) {
                    if IsZeroBranch(op) {
                        branchState[fam] = DecrementDepth(branchState[fam])
                    } else if IsNonZeroBranch(op) {
                        fallthroughState[fam] = DecrementDepth(fallthroughState[fam])
                    }
                }
                if offsetToIndex.TryGetValue(inst.BranchTarget, out let targetIdx) &&
                   inst.BranchTarget >= hStart && inst.BranchTarget < hEnd {
                    EnqueueLocalState(targetIdx, branchState, localIn, queue)
                }
                if i + 1 < count && ins[i + 1].Offset < hEnd {
                    EnqueueLocalState(i + 1, fallthroughState, localIn, queue)
                }
                continue
            }

            if i + 1 < count && ins[i + 1].Offset < hEnd {
                EnqueueLocalState(i + 1, state, localIn, queue)
            }
        }

        return exitState
    }

    private func BuildGuardBranches(ins []ILInstruction) Dictionary[int32, int32] {
        let count = ins.Length
        let guardLocals = Dictionary[int32, int32]()
        let guardFields = Dictionary[string, int32](StringComparer.Ordinal)
        let guardAssignIndexLocal = Dictionary[int32, int32]()
        let guardAssignIndexField = Dictionary[string, int32](StringComparer.Ordinal)
        let directBranches = Dictionary[int32, int32]()

        for i in 0 ... count {
            let inst = ins[i]
            if !inst.IsCall {
                continue
            }
            let target = typeNames.ResolveCallTarget(inst.Token)
            if target == nil {
                continue
            }
            let acqFam = ResolveLockAcquireFamily(target)
            if acqFam >= 0 {
                let prevIdx = FindPrecedingNonNop(ins, i)
                if prevIdx >= 0 {
                    let prev = ins[prevIdx]
                    if prev.IsLocalAddressLoad && prev.LocalOrArgIndex >= 0 {
                        guardLocals[prev.LocalOrArgIndex] = acqFam
                        guardAssignIndexLocal[prev.LocalOrArgIndex] = i
                    } else if prev.OpCode == ILOpCode.Ldflda {
                        if let fieldName = typeNames.ResolveFieldName(prev.Token) {
                            guardFields[fieldName] = acqFam
                            guardAssignIndexField[fieldName] = i
                        }
                    }
                }
            }
            let tryFam = ResolveTryEnterFamily(target)
            if tryFam < 0 {
                continue
            }
            let nextIdx = SkipNops(ins, i + 1)
            if nextIdx < count {
                let next = ins[nextIdx]
                if next.IsLocalStore && next.LocalOrArgIndex >= 0 {
                    guardLocals[next.LocalOrArgIndex] = tryFam
                    guardAssignIndexLocal[next.LocalOrArgIndex] = nextIdx
                } else if next.OpCode == ILOpCode.Stfld {
                    if let fieldName = typeNames.ResolveFieldName(next.Token) {
                        guardFields[fieldName] = tryFam
                        guardAssignIndexField[fieldName] = nextIdx
                    }
                } else if IsZeroBranch(next.OpCode) || IsNonZeroBranch(next.OpCode) {
                    directBranches[nextIdx] = tryFam
                }
            }
        }

        // Invalidate any guard local/field that is mutated after its acquisition assignment.
        let invalidatedLocals = HashSet[int32]()
        let invalidatedFields = HashSet[string](StringComparer.Ordinal)
        for i in 0 ... count {
            let inst = ins[i]
            if inst.IsLocalStore && inst.LocalOrArgIndex >= 0 {
                if guardAssignIndexLocal.TryGetValue(inst.LocalOrArgIndex, out let assignIdx) && i > assignIdx {
                    let _ = invalidatedLocals.Add(inst.LocalOrArgIndex)
                }
            } else if inst.OpCode == ILOpCode.Stfld {
                if let fieldName = typeNames.ResolveFieldName(inst.Token) {
                    if guardAssignIndexField.TryGetValue(fieldName, out let assignIdx) && i > assignIdx {
                        let _ = invalidatedFields.Add(fieldName)
                    }
                }
            }
        }
        for loc in invalidatedLocals {
            let _ = guardLocals.Remove(loc)
        }
        for fld in invalidatedFields {
            let _ = guardFields.Remove(fld)
        }

        // Propagate 1-hop copies from valid guard fields into temp locals (`ldfld guard -> stloc tmp`).
        for i in 0 ... count {
            let inst = ins[i]
            if inst.IsLocalStore && inst.LocalOrArgIndex >= 0 {
                let prevIdx = FindPrecedingNonNop(ins, i)
                if prevIdx >= 0 && ins[prevIdx].OpCode == ILOpCode.Ldfld {
                    if let fieldName = typeNames.ResolveFieldName(ins[prevIdx].Token) {
                        if guardFields.TryGetValue(fieldName, out let fam) {
                            guardLocals[inst.LocalOrArgIndex] = fam
                        }
                    }
                }
            }
        }

        let guardBranchFamily = Dictionary[int32, int32]()
        for kv in directBranches {
            guardBranchFamily[kv.Key] = kv.Value
        }
        for i in 0 ... count {
            let op = ins[i].OpCode
            if !IsZeroBranch(op) && !IsNonZeroBranch(op) {
                continue
            }
            if guardBranchFamily.ContainsKey(i) {
                continue
            }
            let prevIdx = FindPrecedingNonNop(ins, i)
            if prevIdx >= 0 {
                let prev = ins[prevIdx]
                if prev.IsLocalLoad {
                    if guardLocals.TryGetValue(prev.LocalOrArgIndex, out let fam) {
                        guardBranchFamily[i] = fam
                    }
                } else if prev.OpCode == ILOpCode.Ldfld {
                    if let fieldName = typeNames.ResolveFieldName(prev.Token) {
                        if guardFields.TryGetValue(fieldName, out let fam) {
                            guardBranchFamily[i] = fam
                        }
                    }
                }
            }
        }
        return guardBranchFamily
    }

    private func IncrementDepth(depth int32) int32 {
        if depth >= ExactDepthLimit {
            return DepthOverflow
        }
        return depth + 1
    }

    private func DecrementDepth(depth int32) int32 {
        if depth >= DepthOverflow {
            return DepthOverflow
        }
        if depth > 0 {
            return depth - 1
        }
        return 0
    }

    private func EnqueueState(
        index int32,
        candidate []int32,
        inState [][]int32,
        visited []bool,
        queue Queue[int32]
    ) {
        if !visited[index] {
            inState[index] = CloneState(candidate)
            visited[index] = true
            queue.Enqueue(index)
            return
        }
        let existing = inState[index]
        var changed = false
        for fam in 0 ... LockFamilyCount {
            if candidate[fam] > existing[fam] {
                existing[fam] = candidate[fam]
                changed = true
            }
        }
        if changed {
            queue.Enqueue(index)
        }
    }

    private func EnqueueLocalState(
        index int32,
        candidate []int32,
        localIn Dictionary[int32, []int32],
        queue Queue[int32]
    ) {
        if !localIn.TryGetValue(index, out let existing) {
            localIn[index] = CloneState(candidate)
            queue.Enqueue(index)
            return
        }
        var changed = false
        for fam in 0 ... LockFamilyCount {
            if candidate[fam] > existing[fam] {
                existing[fam] = candidate[fam]
                changed = true
            }
        }
        if changed {
            queue.Enqueue(index)
        }
    }

    private func CloneState(state []int32) []int32 {
        let copy = [LockFamilyCount]int32
        for i in 0 ... LockFamilyCount {
            copy[i] = state[i]
        }
        return copy
    }

    private func FindPrecedingNonNop(ins []ILInstruction, index int32) int32 {
        var idx = index - 1
        while idx >= 0 {
            if ins[idx].OpCode != ILOpCode.Nop {
                return idx
            }
            idx -= 1
        }
        return -1
    }

    private func SkipNops(ins []ILInstruction, startIndex int32) int32 {
        var idx = startIndex
        while idx < ins.Length && ins[idx].OpCode == ILOpCode.Nop {
            idx += 1
        }
        return idx
    }

    private func IsZeroBranch(op ILOpCode) bool ->
        op == ILOpCode.Brfalse || op == ILOpCode.Brfalse_s

    private func IsNonZeroBranch(op ILOpCode) bool ->
        op == ILOpCode.Brtrue || op == ILOpCode.Brtrue_s

    private func IsAsyncSuspension(target CallTarget) bool {
        return (target.MethodName == "AwaitUnsafeOnCompleted" || target.MethodName == "AwaitOnCompleted") &&
               target.DeclaringType.StartsWith("System.Runtime.CompilerServices.", StringComparison.Ordinal)
    }

    private func ResolveLockAcquireFamily(target CallTarget) int32 {
        if target.DeclaringType == "System.Threading.Monitor" &&
           (target.MethodName == "Enter" || target.MethodName == "TryEnter") {
            return 0
        }
        if target.DeclaringType == "System.Threading.ReaderWriterLockSlim" {
            return switch target.MethodName {
                case "EnterReadLock" or "TryEnterReadLock": 1
                case "EnterUpgradeableReadLock" or "TryEnterUpgradeableReadLock": 2
                case "EnterWriteLock" or "TryEnterWriteLock": 3
                default: -1
            }
        }
        if target.DeclaringType == "System.Threading.SpinLock" &&
           (target.MethodName == "Enter" || target.MethodName == "TryEnter") {
            return 4
        }
        if target.DeclaringType == "System.Threading.Lock" &&
           (target.MethodName == "Enter" || target.MethodName == "TryEnter" || target.MethodName == "EnterScope") {
            return 5
        }
        return -1
    }

    private func ResolveTryEnterFamily(target CallTarget) int32 {
        if target.DeclaringType == "System.Threading.Monitor" && target.MethodName == "TryEnter" {
            return 0
        }
        if target.DeclaringType == "System.Threading.ReaderWriterLockSlim" {
            return switch target.MethodName {
                case "TryEnterReadLock": 1
                case "TryEnterUpgradeableReadLock": 2
                case "TryEnterWriteLock": 3
                default: -1
            }
        }
        if target.DeclaringType == "System.Threading.SpinLock" && target.MethodName == "TryEnter" {
            return 4
        }
        if target.DeclaringType == "System.Threading.Lock" && target.MethodName == "TryEnter" {
            return 5
        }
        return -1
    }

    private func ResolveLockReleaseFamily(target CallTarget) int32 {
        if target.DeclaringType == "System.Threading.Monitor" && target.MethodName == "Exit" {
            return 0
        }
        if target.DeclaringType == "System.Threading.ReaderWriterLockSlim" {
            return switch target.MethodName {
                case "ExitReadLock": 1
                case "ExitUpgradeableReadLock": 2
                case "ExitWriteLock": 3
                default: -1
            }
        }
        if target.DeclaringType == "System.Threading.SpinLock" && target.MethodName == "Exit" {
            return 4
        }
        if (target.DeclaringType == "System.Threading.Lock" && target.MethodName == "Exit") ||
           (target.DeclaringType == "System.Threading.Lock+Scope" && target.MethodName == "Dispose") {
            return 5
        }
        return -1
    }

    private func LockFamilyName(family int32) string {
        return switch family {
            case 0: "Monitor"
            case 1: "ReaderWriterLockSlim(Read)"
            case 2: "ReaderWriterLockSlim(UpgradeableRead)"
            case 3: "ReaderWriterLockSlim(Write)"
            case 4: "SpinLock"
            case 5: "System.Threading.Lock"
            default: "SyncLock"
        }
    }
}
