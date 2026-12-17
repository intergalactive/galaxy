package Galaxy.Architecture.Tests

import Galaxy.Architecture.Metadata
import System
import System.Collections.Generic
import System.Reflection.Metadata

internal data class BlockingAllowlistEntry(
    Assembly string,
    TypeName string,
    MethodName string,
    Rationale string
) {
    internal func Key() string -> "$Assembly|$TypeName|$MethodName"
}

internal class BlockingAllowlist {
    internal let Entries Dictionary[string, BlockingAllowlistEntry]
    internal let FormatErrors []string

    internal init(entries Dictionary[string, BlockingAllowlistEntry], formatErrors []string) {
        Entries = entries
        FormatErrors = formatErrors
    }

    shared {
        internal func Empty() BlockingAllowlist ->
            BlockingAllowlist(Dictionary[string, BlockingAllowlistEntry](StringComparer.Ordinal), Array.Empty[string]())

        internal func Parse(lines []string) BlockingAllowlist {
            let entries = Dictionary[string, BlockingAllowlistEntry](StringComparer.Ordinal)
            let errors = List[string]()
            for i in 0 ... lines.Length {
                let raw = lines[i].Trim()
                if raw.Length == 0 || raw.StartsWith("#", StringComparison.Ordinal) {
                    continue
                }
                let parts = raw.Split('|', 4)
                if parts.Length != 4 {
                    errors.Add("Allowlist line ${i + 1}: expected '<Assembly>|<TypeName>|<MethodName>|<Rationale>'")
                    continue
                }
                let asm = parts[0].Trim()
                let typeName = parts[1].Trim()
                let methodName = parts[2].Trim()
                let rationale = parts[3].Trim()
                if asm.Length == 0 || typeName.Length == 0 || methodName.Length == 0 || rationale.Length == 0 {
                    errors.Add("Allowlist line ${i + 1}: assembly, type, method, and rationale must all be non-empty")
                    continue
                }
                let entry = BlockingAllowlistEntry(asm, typeName, methodName, rationale)
                let key = entry.Key()
                if !entries.TryAdd(key, entry) {
                    errors.Add("Allowlist line ${i + 1}: duplicate entry '$key'")
                }
            }
            return BlockingAllowlist(entries, errors.ToArray())
        }
    }
}

internal class AsyncDiscipline {
    private const LockFamilyCount int32 = 6
    private const MaxLockDepth int32 = 4

    shared {
        internal func CheckAssemblies(assemblies []ManagedAssembly, allowlist BlockingAllowlist) []string {
            let violations = List[string](allowlist.FormatErrors)
            let matchedKeys = HashSet[string](StringComparer.Ordinal)
            for assembly in assemblies {
                let checker = AsyncDiscipline(assembly, allowlist, matchedKeys)
                violations.AddRange(checker.Run())
            }
            let staleKeys = List[string]()
            for kv in allowlist.Entries {
                if !matchedKeys.Contains(kv.Key) {
                    staleKeys.Add(kv.Key)
                }
            }
            staleKeys.Sort(StringComparer.Ordinal)
            for key in staleKeys {
                violations.Add("StaleBlockingAllowlist: $key")
            }
            return violations.ToArray()
        }

        internal func CheckAssembly(assembly ManagedAssembly, allowlist BlockingAllowlist) []string {
            return CheckAssemblies([]ManagedAssembly{assembly}, allowlist)
        }
    }

    private let assembly ManagedAssembly
    private let reader MetadataReader
    private let typeNames UninstantiatedTypeNames
    private let stateMachines Dictionary[string, MethodOrigin]
    private let allowlist BlockingAllowlist
    private let matchedAllowlistKeys HashSet[string]

    private init(assembly ManagedAssembly, allowlist BlockingAllowlist, matchedAllowlistKeys HashSet[string]) {
        this.assembly = assembly
        reader = assembly.Metadata
        typeNames = UninstantiatedTypeNames(assembly)
        stateMachines = typeNames.MapAsyncStateMachines()
        this.allowlist = allowlist
        this.matchedAllowlistKeys = matchedAllowlistKeys
    }

    private func Run() []string {
        let violations = List[string]()
        for typeHandle in reader.TypeDefinitions {
            let typeDef = reader.GetTypeDefinition(typeHandle)
            let rawTypeName = assembly.TypeName(typeDef)
            let isAsyncStateMachine = typeNames.ImplementsInterface(
                typeDef,
                "System.Runtime.CompilerServices.IAsyncStateMachine"
            )
            for methodHandle in typeDef.GetMethods() {
                let methodDef = reader.GetMethodDefinition(methodHandle)
                let body = ILDecoder.Decode(assembly, methodDef)
                if body == nil {
                    continue
                }
                let rawMethodName = reader.GetString(methodDef.Name)
                let isMoveNext = isAsyncStateMachine &&
                    (rawMethodName == "MoveNext" || rawMethodName.EndsWith(".MoveNext", StringComparison.Ordinal))
                let site = ResolveLogicalSite(rawTypeName, rawMethodName, isMoveNext)

                CheckDiscardedSpawns(site, body, violations)
                CheckBlockingWaits(site, isMoveNext, body, violations)
                if isMoveNext {
                    CheckSyncLockAcrossAwait(site, body, violations)
                }
            }
        }
        return violations.ToArray()
    }

    private func ResolveLogicalSite(rawTypeName string, rawMethodName string, isMoveNext bool) MethodOrigin {
        if isMoveNext {
            if stateMachines.TryGetValue(rawTypeName, out let origin) {
                return origin
            }
        }
        return MethodOrigin(rawTypeName, rawMethodName)
    }

    private func SiteKey(site MethodOrigin) string -> "${assembly.Name}|${site.TypeName}|${site.MethodName}"

    // Rule 1: Detect fire-and-forget spawns and discarded Task / ValueTask / OwnedTaskHandle calls.
    private func CheckDiscardedSpawns(site MethodOrigin, body DecodedMethodBody, violations List[string]) {
        let ins = body.Instructions
        let readLocals = CollectReadLocals(ins)

        for i in 0 ... ins.Length {
            let inst = ins[i]
            if !inst.IsCall {
                continue
            }
            let target = typeNames.ResolveCallTarget(inst.Token)
            if target == nil {
                continue
            }
            var isTrackedSpawn = IsSpawnTarget(target)
            if !isTrackedSpawn {
                if let returnType = typeNames.ResolveCallReturnType(inst.Token) {
                    isTrackedSpawn = IsTaskLikeReturnType(returnType)
                }
            }
            if !isTrackedSpawn {
                continue
            }
            let nextIndex = SkipNops(ins, i + 1)
            if nextIndex >= ins.Length {
                continue
            }
            let next = ins[nextIndex]
            if next.OpCode == ILOpCode.Pop {
                violations.Add(
                    "DiscardedTask: ${SiteKey(site)} discards ${target.DeclaringType}::${target.MethodName} at IL_${inst.Offset:X4}"
                )
            } else if next.IsLocalStore && next.LocalOrArgIndex >= 0 && !readLocals.Contains(next.LocalOrArgIndex) {
                violations.Add(
                    "DiscardedTask: ${SiteKey(site)} discards ${target.DeclaringType}::${target.MethodName} into unread local V_${next.LocalOrArgIndex} at IL_${inst.Offset:X4}"
                )
            }
        }
    }

    // Rule 2: Detect blocking waits outside the explicit allowlist.
    private func CheckBlockingWaits(
        site MethodOrigin,
        isMoveNext bool,
        body DecodedMethodBody,
        violations List[string]
    ) {
        let ins = body.Instructions
        let uncheckedAwaiterCalls = if isMoveNext {
            FindUncheckedAwaiterGetResultIndices(ins)
        } else {
            HashSet[int32]()
        }

        let key = SiteKey(site)
        for i in 0 ... ins.Length {
            let inst = ins[i]
            if !inst.IsCall {
                continue
            }
            let target = typeNames.ResolveCallTarget(inst.Token)
            if target == nil {
                continue
            }
            var isBlocking = IsAlwaysBlockingTarget(target)
            if !isBlocking && IsAwaiterGetResultTarget(target) {
                if !isMoveNext || uncheckedAwaiterCalls.Contains(i) {
                    isBlocking = true
                }
            }
            if !isBlocking {
                continue
            }
            if allowlist.Entries.ContainsKey(key) {
                let _ = matchedAllowlistKeys.Add(key)
            } else {
                violations.Add(
                    "BlockingWait: $key calls ${target.DeclaringType}::${target.MethodName} at IL_${inst.Offset:X4}"
                )
            }
        }
    }

    // Rule 3: Detect any sync lock held across an async suspension point inside IAsyncStateMachine.MoveNext().
    private func CheckSyncLockAcrossAwait(site MethodOrigin, body DecodedMethodBody, violations List[string]) {
        let ins = body.Instructions
        let count = ins.Length
        if count == 0 {
            return
        }

        let offsetToIndex = Dictionary[int32, int32](count)
        for i in 0 ... count {
            offsetToIndex[ins[i].Offset] = i
        }

        // Precompute which lock families each Finally handler releases.
        let regions = body.ExceptionRegions
        let finallyReleases = [regions.Length][]int32
        for r in 0 ... regions.Length {
            let region = regions[r]
            if region.Kind != ExceptionRegionKind.Finally {
                finallyReleases[r] = Array.Empty[int32]()
                continue
            }
            let released = [LockFamilyCount]int32
            let hStart = region.HandlerOffset
            let hEnd = hStart + region.HandlerLength
            for i in 0 ... count {
                let off = ins[i].Offset
                if off < hStart || off >= hEnd {
                    continue
                }
                if !ins[i].IsCall {
                    continue
                }
                if let target = typeNames.ResolveCallTarget(ins[i].Token) {
                    let fam = ResolveLockReleaseFamily(target)
                    if fam >= 0 {
                        released[fam] += 1
                    }
                }
            }
            finallyReleases[r] = released
        }

        // Identify boolean guard locals/fields populated by TryEnter or Enter(..., ref bool lockTaken) calls
        // so false branches clear the speculative acquisition (covers both locals and hoisted async fields).
        let tryEnterGuardLocals = Dictionary[int32, int32]()
        let tryEnterGuardFields = Dictionary[string, int32](StringComparer.Ordinal)
        let directTryEnterBranches = Dictionary[int32, int32]()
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
                        tryEnterGuardLocals[prev.LocalOrArgIndex] = acqFam
                    } else if prev.OpCode == ILOpCode.Ldflda {
                        if let fieldName = typeNames.ResolveFieldName(prev.Token) {
                            tryEnterGuardFields[fieldName] = acqFam
                        }
                    }
                }
            }
            let tryFam = ResolveTryEnterFamily(target)
            if tryFam < 0 {
                continue
            }
            // Check boolean return value stored to local/field or immediately branched on
            let nextIdx = SkipNops(ins, i + 1)
            if nextIdx < count {
                let next = ins[nextIdx]
                if next.IsLocalStore && next.LocalOrArgIndex >= 0 {
                    tryEnterGuardLocals[next.LocalOrArgIndex] = tryFam
                } else if next.OpCode == ILOpCode.Stfld {
                    if let fieldName = typeNames.ResolveFieldName(next.Token) {
                        tryEnterGuardFields[fieldName] = tryFam
                    }
                } else if IsZeroBranch(next.OpCode) || IsNonZeroBranch(next.OpCode) {
                    directTryEnterBranches[nextIdx] = tryFam
                }
            }
        }

        // Propagate 1-hop copies from guard fields into temp locals (`ldfld guard -> stloc tmp`).
        for i in 0 ... count {
            let inst = ins[i]
            if inst.IsLocalStore && inst.LocalOrArgIndex >= 0 {
                let prevIdx = FindPrecedingNonNop(ins, i)
                if prevIdx >= 0 && ins[prevIdx].OpCode == ILOpCode.Ldfld {
                    if let fieldName = typeNames.ResolveFieldName(ins[prevIdx].Token) {
                        if tryEnterGuardFields.TryGetValue(fieldName, out let fam) {
                            tryEnterGuardLocals[inst.LocalOrArgIndex] = fam
                        }
                    }
                }
            }
        }

        // Precompute branch instructions testing a TryEnter guard local or field (`ldloc/ldfld; brfalse/brtrue`).
        let guardBranchFamily = Dictionary[int32, int32]()
        for kv in directTryEnterBranches {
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
                    if tryEnterGuardLocals.TryGetValue(prev.LocalOrArgIndex, out let fam) {
                        guardBranchFamily[i] = fam
                    }
                } else if prev.OpCode == ILOpCode.Ldfld {
                    if let fieldName = typeNames.ResolveFieldName(prev.Token) {
                        if tryEnterGuardFields.TryGetValue(fieldName, out let fam) {
                            guardBranchFamily[i] = fam
                        }
                    }
                }
            }
        }

        // Forward worklist dataflow analysis tracking max held depth per lock family at each instruction.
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
                                        "SyncLockAcrossAwait: ${SiteKey(site)} holds $famName across await suspension (${target.DeclaringType}::${target.MethodName}) at IL_${inst.Offset:X4}"
                                    )
                                }
                            }
                        }
                    }

                    let acqFam = ResolveLockAcquireFamily(target)
                    if acqFam >= 0 && state[acqFam] < MaxLockDepth {
                        state[acqFam] += 1
                    }
                    let relFam = ResolveLockReleaseFamily(target)
                    if relFam >= 0 && state[relFam] > 0 {
                        state[relFam] -= 1
                    }
                }
            }

            // Propagate exception edges into enclosing Catch/Filter handlers after running intervening Finally handlers.
            for r in 0 ... regions.Length {
                let region = regions[r]
                if region.Kind != ExceptionRegionKind.Catch && region.Kind != ExceptionRegionKind.Filter {
                    continue
                }
                if inst.Offset < region.TryOffset || inst.Offset >= region.TryOffset + region.TryLength {
                    continue
                }
                if offsetToIndex.TryGetValue(region.HandlerOffset, out let handlerIdx) {
                    let catchState = ApplyExitedFinallyRegions(inst.Offset, region.HandlerOffset, state, regions, finallyReleases)
                    EnqueueState(handlerIdx, catchState, inState, visited, queue)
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
                    let afterFinally = ApplyExitedFinallyRegions(inst.Offset, inst.BranchTarget, state, regions, finallyReleases)
                    EnqueueState(targetIdx, afterFinally, inState, visited, queue)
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
                        if branchState[fam] > 0 {
                            branchState[fam] -= 1
                        }
                    } else if IsNonZeroBranch(op) {
                        if fallthroughState[fam] > 0 {
                            fallthroughState[fam] -= 1
                        }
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

    private func ApplyExitedFinallyRegions(
        fromOffset int32,
        toOffset int32,
        state []int32,
        regions System.Collections.Immutable.ImmutableArray[ExceptionRegion],
        finallyReleases [][]int32
    ) []int32 {
        let next = CloneState(state)
        for r in 0 ... regions.Length {
            let region = regions[r]
            if region.Kind != ExceptionRegionKind.Finally {
                continue
            }
            let tryStart = region.TryOffset
            let tryEnd = tryStart + region.TryLength
            if fromOffset >= tryStart && fromOffset < tryEnd && (toOffset < tryStart || toOffset >= tryEnd) {
                let releases = finallyReleases[r]
                if releases.Length == LockFamilyCount {
                    for fam in 0 ... LockFamilyCount {
                        if releases[fam] > 0 {
                            let updated = next[fam] - releases[fam]
                            next[fam] = if updated > 0 { updated } else { 0 }
                        }
                    }
                }
            }
        }
        return next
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

    private func CloneState(state []int32) []int32 {
        let copy = [LockFamilyCount]int32
        for i in 0 ... LockFamilyCount {
            copy[i] = state[i]
        }
        return copy
    }

    private func CollectReadLocals(ins []ILInstruction) HashSet[int32] {
        let reads = HashSet[int32]()
        for inst in ins {
            if (inst.IsLocalLoad || inst.IsLocalAddressLoad) && inst.LocalOrArgIndex >= 0 {
                let _ = reads.Add(inst.LocalOrArgIndex)
            }
        }
        return reads
    }

    // Tracks per-instruction unchecked awaiter locals inside IAsyncStateMachine.MoveNext().
    // A local becomes unchecked when populated by `GetAwaiter() -> stloc N` and becomes checked
    // once `get_IsCompleted()` / `Await*OnCompleted()` runs on it or it is restored from a field
    // (`ldfld -> stloc N`). This catches explicit `task.GetAwaiter().GetResult()` inside async
    // methods even when Release compilation reuses the same local slot as an earlier `await`.
    private func FindUncheckedAwaiterGetResultIndices(ins []ILInstruction) HashSet[int32] {
        let count = ins.Length
        let flagged = HashSet[int32]()
        if count == 0 {
            return flagged
        }

        let offsetToIndex = Dictionary[int32, int32](count)
        for i in 0 ... count {
            offsetToIndex[ins[i].Offset] = i
        }

        let inUnchecked = [count]HashSet[int32]?
        let queue = Queue[int32]()
        inUnchecked[0] = HashSet[int32]()
        queue.Enqueue(0)

        while queue.Count > 0 {
            let i = queue.Dequeue()
            let inst = ins[i]
            let current = HashSet[int32](inUnchecked[i]!!)

            if inst.IsCall {
                if let target = typeNames.ResolveCallTarget(inst.Token) {
                    if IsAwaiterGetResultTarget(target) {
                        let receiverLocal = FindPrecedingLocalAddress(ins, i)
                        if receiverLocal < 0 || current.Contains(receiverLocal) {
                            let _ = flagged.Add(i)
                        }
                    } else if target.MethodName == "GetAwaiter" {
                        let nextIdx = SkipNops(ins, i + 1)
                        if nextIdx < count && ins[nextIdx].IsLocalStore && ins[nextIdx].LocalOrArgIndex >= 0 {
                            let _ = current.Add(ins[nextIdx].LocalOrArgIndex)
                        }
                    } else if target.MethodName == "get_IsCompleted" &&
                              target.DeclaringType.StartsWith("System.Runtime.CompilerServices.", StringComparison.Ordinal) {
                        let receiverLocal = FindPrecedingLocalAddress(ins, i)
                        if receiverLocal >= 0 {
                            let _ = current.Remove(receiverLocal)
                        }
                    } else if IsAsyncSuspension(target) {
                        for back in 1 ... 6 {
                            let idx = i - back
                            if idx < 0 {
                                break
                            }
                            if ins[idx].IsLocalAddressLoad && ins[idx].LocalOrArgIndex >= 0 {
                                let _ = current.Remove(ins[idx].LocalOrArgIndex)
                            }
                        }
                    }
                }
            } else if inst.IsLocalStore && inst.LocalOrArgIndex >= 0 {
                // Any non-GetAwaiter store into local N (including ldfld resume restore) clears unchecked state.
                let prevIdx = FindPrecedingNonNop(ins, i)
                var fromGetAwaiter = false
                if prevIdx >= 0 && ins[prevIdx].IsCall {
                    if let prevTarget = typeNames.ResolveCallTarget(ins[prevIdx].Token) {
                        fromGetAwaiter = prevTarget.MethodName == "GetAwaiter"
                    }
                }
                if !fromGetAwaiter {
                    let _ = current.Remove(inst.LocalOrArgIndex)
                }
            }

            let op = inst.OpCode
            if op == ILOpCode.Ret || op == ILOpCode.Throw || op == ILOpCode.Rethrow ||
               op == ILOpCode.Endfinally || op == ILOpCode.Endfilter {
                continue
            }
            if op == ILOpCode.Br || op == ILOpCode.Br_s || op == ILOpCode.Leave || op == ILOpCode.Leave_s {
                if offsetToIndex.TryGetValue(inst.BranchTarget, out let targetIdx) {
                    MergeUncheckedLocals(targetIdx, current, inUnchecked, queue)
                }
                continue
            }
            if op == ILOpCode.Switch {
                for targetOffset in inst.SwitchTargets {
                    if offsetToIndex.TryGetValue(targetOffset, out let targetIdx) {
                        MergeUncheckedLocals(targetIdx, current, inUnchecked, queue)
                    }
                }
                if i + 1 < count {
                    MergeUncheckedLocals(i + 1, current, inUnchecked, queue)
                }
                continue
            }
            if inst.BranchTarget >= 0 {
                if offsetToIndex.TryGetValue(inst.BranchTarget, out let targetIdx) {
                    MergeUncheckedLocals(targetIdx, current, inUnchecked, queue)
                }
                if i + 1 < count {
                    MergeUncheckedLocals(i + 1, current, inUnchecked, queue)
                }
                continue
            }
            if i + 1 < count {
                MergeUncheckedLocals(i + 1, current, inUnchecked, queue)
            }
        }

        return flagged
    }

    private func MergeUncheckedLocals(
        index int32,
        candidate HashSet[int32],
        inUnchecked []HashSet[int32]?,
        queue Queue[int32]
    ) {
        if let existing = inUnchecked[index] {
            var changed = false
            for local in candidate {
                if existing.Add(local) {
                    changed = true
                }
            }
            if changed {
                queue.Enqueue(index)
            }
            return
        }
        inUnchecked[index] = HashSet[int32](candidate)
        queue.Enqueue(index)
    }

    private func IsTaskLikeReturnType(returnType string) bool {
        return switch returnType {
            case "System.Threading.Tasks.Task" or
                 "System.Threading.Tasks.Task`1" or
                 "System.Threading.Tasks.ValueTask" or
                 "System.Threading.Tasks.ValueTask`1" or
                 "Galaxy.Base.Concurrency.OwnedTaskHandle" or
                 "Galaxy.Base.Concurrency.OwnedTaskHandle`1": true
            default: false
        }
    }

    private func FindPrecedingLocalAddress(ins []ILInstruction, callIndex int32) int32 {
        var idx = callIndex - 1
        while idx >= 0 {
            let op = ins[idx].OpCode
            if op == ILOpCode.Nop || op == ILOpCode.Constrained {
                idx -= 1
                continue
            }
            if ins[idx].IsLocalAddressLoad {
                return ins[idx].LocalOrArgIndex
            }
            return -1
        }
        return -1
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

    private func IsAlwaysBlockingTarget(target CallTarget) bool {
        if target.DeclaringType == "System.Threading.Tasks.Task" &&
           (target.MethodName == "Wait" || target.MethodName == "WaitAll" || target.MethodName == "WaitAny") {
            return true
        }
        if target.MethodName == "get_Result" &&
           (target.DeclaringType == "System.Threading.Tasks.Task`1" ||
            target.DeclaringType == "System.Threading.Tasks.ValueTask`1") {
            return true
        }
        if target.DeclaringType == "System.Threading.Thread" && target.MethodName == "Sleep" {
            return true
        }
        return false
    }

    private func IsAwaiterGetResultTarget(target CallTarget) bool {
        if target.MethodName != "GetResult" {
            return false
        }
        return switch target.DeclaringType {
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
