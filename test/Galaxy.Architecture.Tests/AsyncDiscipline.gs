package Galaxy.Architecture.Tests

import Galaxy.Architecture.Metadata
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Reflection.Metadata

internal data class BlockingAllowlistEntry(
    Assembly string,
    TypeName string,
    MethodSignature string,
    CallTarget string,
    Rationale string
) {
    internal func Key() string -> "$Assembly|$TypeName|$MethodSignature|$CallTarget"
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
                let parts = raw.Split('|', 5)
                if parts.Length != 5 {
                    errors.Add("Allowlist line ${i + 1}: expected '<Assembly>|<TypeName>|<MethodName><Signature>|<TargetType>::<TargetMethod><TargetSignature>|<Rationale>'")
                    continue
                }
                let asm = parts[0].Trim()
                let typeName = parts[1].Trim()
                let methodSig = parts[2].Trim()
                let callTarget = parts[3].Trim()
                let rationale = parts[4].Trim()
                if asm.Length == 0 || typeName.Length == 0 || methodSig.Length == 0 || callTarget.Length == 0 || rationale.Length == 0 {
                    errors.Add("Allowlist line ${i + 1}: assembly, type, method signature, call target, and rationale must all be non-empty")
                    continue
                }
                if !methodSig.Contains('(') || !methodSig.Contains("):") {
                    errors.Add("Allowlist line ${i + 1}: method entry '$methodSig' must include full signature '<Name>(<Params>):<Return>'")
                    continue
                }
                if !callTarget.Contains("::") || !callTarget.Contains('(') || !callTarget.Contains("):") {
                    errors.Add("Allowlist line ${i + 1}: call target '$callTarget' must include '<DeclaringType>::<MethodName>(<Params>):<Return>'")
                    continue
                }
                let entry = BlockingAllowlistEntry(asm, typeName, methodSig, callTarget, rationale)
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
                let rawSignature = typeNames.FormatMethodSignature(methodDef)
                let isMoveNext = isAsyncStateMachine &&
                    (rawMethodName == "MoveNext" || rawMethodName.EndsWith(".MoveNext", StringComparison.Ordinal))
                let site = ResolveLogicalSite(rawTypeName, rawMethodName, rawSignature, isMoveNext)
                let siteKey = SiteKey(site)

                let discardAnalyzer = DiscardedTaskAnalyzer(typeNames, rawTypeName, isMoveNext, siteKey)
                discardAnalyzer.Analyze(body, violations)

                CheckBlockingWaits(siteKey, rawTypeName, isMoveNext, body, violations)

                let pollingAnalyzer = PollingLoopAnalyzer(typeNames, isMoveNext, siteKey, allowlist, matchedAllowlistKeys)
                pollingAnalyzer.Analyze(body, violations)

                if isMoveNext {
                    let lockAnalyzer = SyncLockAnalyzer(typeNames, siteKey)
                    lockAnalyzer.Analyze(body, violations)
                }
            }
        }
        return violations.ToArray()
    }

    private func ResolveLogicalSite(
        rawTypeName string,
        rawMethodName string,
        rawSignature string,
        isMoveNext bool
    ) MethodOrigin {
        if isMoveNext {
            if stateMachines.TryGetValue(rawTypeName, out let origin) {
                return origin
            }
        }
        return MethodOrigin(rawTypeName, rawMethodName, rawSignature)
    }

    private func SiteKey(site MethodOrigin) string -> "${assembly.Name}|${site.TypeName}|${site.MethodKey()}"

    // Rule 2: Detect blocking waits outside the explicit signature- and call-target-scoped allowlist.
    private func CheckBlockingWaits(
        siteKey string,
        rawTypeName string,
        isMoveNext bool,
        body DecodedMethodBody,
        violations List[string]
    ) {
        let ins = body.Instructions
        let provenCompilerAwaitCalls = if isMoveNext {
            FindProvenCompilerAwaitGetResultIndices(ins, body.ExceptionRegions, rawTypeName)
        } else {
            HashSet[int32]()
        }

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
                if !isMoveNext || !provenCompilerAwaitCalls.Contains(i) {
                    isBlocking = true
                }
            }
            if !isBlocking {
                continue
            }
            let targetKey = target.FullKey()
            let allowKey = "$siteKey|$targetKey"
            if allowlist.Entries.ContainsKey(allowKey) {
                let _ = matchedAllowlistKeys.Add(allowKey)
            } else {
                violations.Add("BlockingWait: $siteKey calls $targetKey at IL_${inst.Offset:X4}")
            }
        }
    }

    // Identifies ONLY proven compiler-generated await-resume `GetResult()` calls inside
    // IAsyncStateMachine.MoveNext(). All exception-handler regions (catch/finally/fault/filter)
    // are seeded and propagated, and both local awaiters (`ldloca`) and hoisted state-machine
    // field awaiters (`ldflda`) are tracked so explicit `task.GetAwaiter().GetResult()` inside
    // handlers or reusing an earlier awaiter slot is never exempted.
    private func FindProvenCompilerAwaitGetResultIndices(
        ins []ILInstruction,
        regions ImmutableArray[ExceptionRegion],
        rawTypeName string
    ) HashSet[int32] {
        let count = ins.Length
        let proven = HashSet[int32]()
        if count == 0 {
            return proven
        }

        let offsetToIndex = Dictionary[int32, int32](count)
        for i in 0 ... count {
            offsetToIndex[ins[i].Offset] = i
        }

        // State-machine fields that store compiler-managed awaiters for Await*OnCompleted
        // hold already-completed awaiters when MoveNext() re-enters at a resume state.
        let compilerAwaiterFields = CollectCompilerAwaiterFields(ins, rawTypeName)

        let inUnchecked = [count]HashSet[string]?
        let inChecked = [count]HashSet[string]?
        let visited = [count]bool
        let queue = Queue[int32]()

        SeedAwaiterState(0, HashSet[string](StringComparer.Ordinal), HashSet[string](compilerAwaiterFields, StringComparer.Ordinal), inUnchecked, inChecked, visited, queue)
        for region in regions {
            if offsetToIndex.TryGetValue(region.HandlerOffset, out let handlerIdx) {
                SeedAwaiterState(handlerIdx, HashSet[string](StringComparer.Ordinal), HashSet[string](StringComparer.Ordinal), inUnchecked, inChecked, visited, queue)
            }
            if region.Kind == ExceptionRegionKind.Filter && offsetToIndex.TryGetValue(region.FilterOffset, out let filterIdx) {
                SeedAwaiterState(filterIdx, HashSet[string](StringComparer.Ordinal), HashSet[string](StringComparer.Ordinal), inUnchecked, inChecked, visited, queue)
            }
        }

        let unsafeGetResult = HashSet[int32]()
        let seenGetResult = HashSet[int32]()

        while queue.Count > 0 {
            let i = queue.Dequeue()
            let inst = ins[i]
            let unchecked = HashSet[string](inUnchecked[i]!!, StringComparer.Ordinal)
            let checked = HashSet[string](inChecked[i]!!, StringComparer.Ordinal)

            // Propagate exception edges into enclosing handlers before applying inst.
            for region in regions {
                if inst.Offset < region.TryOffset || inst.Offset >= region.TryOffset + region.TryLength {
                    continue
                }
                if offsetToIndex.TryGetValue(region.HandlerOffset, out let handlerIdx) {
                    SeedAwaiterState(handlerIdx, unchecked, checked, inUnchecked, inChecked, visited, queue)
                }
                if region.Kind == ExceptionRegionKind.Filter && offsetToIndex.TryGetValue(region.FilterOffset, out let filterIdx) {
                    SeedAwaiterState(filterIdx, unchecked, checked, inUnchecked, inChecked, visited, queue)
                }
            }

            if inst.IsCall {
                if let target = typeNames.ResolveCallTarget(inst.Token) {
                    if IsAwaiterGetResultTarget(target) {
                        let _ = seenGetResult.Add(i)
                        let slot = FindPrecedingAwaiterSlot(ins, i, rawTypeName)
                        if slot == nil || unchecked.Contains(slot) || !checked.Contains(slot) {
                            let _ = unsafeGetResult.Add(i)
                        }
                    } else if target.MethodName == "GetAwaiter" {
                        let nextIdx = SkipNopsAndDup(ins, i + 1)
                        if nextIdx < count {
                            if let slot = ResolveStoreSlot(ins[nextIdx], rawTypeName) {
                                let _ = unchecked.Add(slot)
                                let _ = checked.Remove(slot)
                            }
                        }
                    } else if target.MethodName == "get_IsCompleted" &&
                              target.DeclaringType.StartsWith("System.Runtime.CompilerServices.", StringComparison.Ordinal) {
                        if let slot = FindPrecedingAwaiterSlot(ins, i, rawTypeName) {
                            let _ = unchecked.Remove(slot)
                            let _ = checked.Add(slot)
                        }
                    } else if IsAsyncSuspension(target) {
                        for back in 1 ... 6 {
                            let idx = i - back
                            if idx < 0 {
                                break
                            }
                            if let slot = ResolveAddressSlot(ins[idx], rawTypeName) {
                                let _ = unchecked.Remove(slot)
                                let _ = checked.Add(slot)
                            }
                        }
                    }
                }
            } else if let slot = ResolveStoreSlot(inst, rawTypeName) {
                let prevIdx = FindPrecedingNonNopOrDup(ins, i)
                if prevIdx >= 0 && ins[prevIdx].OpCode == ILOpCode.Ldfld && IsCompilerAwaiterField(ins[prevIdx], rawTypeName, compilerAwaiterFields) {
                    // Compiler async resume restores awaiter from a compiler-saved awaiter field (`ldfld [dup] -> stloc`).
                    let _ = unchecked.Remove(slot)
                    let _ = checked.Add(slot)
                } else {
                    var fromGetAwaiter = false
                    if prevIdx >= 0 && ins[prevIdx].IsCall {
                        if let prevTarget = typeNames.ResolveCallTarget(ins[prevIdx].Token) {
                            fromGetAwaiter = prevTarget.MethodName == "GetAwaiter"
                        }
                    }
                    if !fromGetAwaiter {
                        let _ = unchecked.Remove(slot)
                        let _ = checked.Remove(slot)
                    }
                }
            }

            let op = inst.OpCode
            if op == ILOpCode.Ret || op == ILOpCode.Throw || op == ILOpCode.Rethrow ||
               op == ILOpCode.Endfinally || op == ILOpCode.Endfilter {
                continue
            }
            if op == ILOpCode.Br || op == ILOpCode.Br_s || op == ILOpCode.Leave || op == ILOpCode.Leave_s {
                if offsetToIndex.TryGetValue(inst.BranchTarget, out let targetIdx) {
                    SeedAwaiterState(targetIdx, unchecked, checked, inUnchecked, inChecked, visited, queue)
                }
                continue
            }
            if op == ILOpCode.Switch {
                for targetOffset in inst.SwitchTargets {
                    if offsetToIndex.TryGetValue(targetOffset, out let targetIdx) {
                        SeedAwaiterState(targetIdx, unchecked, checked, inUnchecked, inChecked, visited, queue)
                    }
                }
                if i + 1 < count {
                    SeedAwaiterState(i + 1, unchecked, checked, inUnchecked, inChecked, visited, queue)
                }
                continue
            }
            if inst.BranchTarget >= 0 {
                if offsetToIndex.TryGetValue(inst.BranchTarget, out let targetIdx) {
                    SeedAwaiterState(targetIdx, unchecked, checked, inUnchecked, inChecked, visited, queue)
                }
                if i + 1 < count {
                    SeedAwaiterState(i + 1, unchecked, checked, inUnchecked, inChecked, visited, queue)
                }
                continue
            }
            if i + 1 < count {
                SeedAwaiterState(i + 1, unchecked, checked, inUnchecked, inChecked, visited, queue)
            }
        }

        for idx in seenGetResult {
            if !unsafeGetResult.Contains(idx) {
                let _ = proven.Add(idx)
            }
        }
        return proven
    }

    private func CollectCompilerAwaiterFields(ins []ILInstruction, rawTypeName string) HashSet[string] {
        let fields = HashSet[string](StringComparer.Ordinal)
        let awaiterLocals = HashSet[int32]()
        for i in 0 ... ins.Length {
            if !ins[i].IsCall {
                continue
            }
            let target = typeNames.ResolveCallTarget(ins[i].Token)
            if target == nil || !IsAsyncSuspension(target) {
                continue
            }
            for back in 1 ... 6 {
                let idx = i - back
                if idx < 0 {
                    break
                }
                if ins[idx].OpCode == ILOpCode.Ldflda {
                    if let field = typeNames.ResolveFieldTarget(ins[idx].Token) {
                        if field.OwnerType == rawTypeName {
                            let _ = fields.Add("F:${field.FieldName}")
                        }
                    }
                } else if ins[idx].IsLocalAddressLoad && ins[idx].LocalOrArgIndex >= 0 {
                    let _ = awaiterLocals.Add(ins[idx].LocalOrArgIndex)
                }
            }
        }
        // Also collect fields into which a compiler awaiter local is saved (`ldloc V_awaiter -> stfld <>u__N`).
        for i in 0 ... ins.Length {
            if ins[i].OpCode != ILOpCode.Stfld {
                continue
            }
            let prevIdx = FindPrecedingNonNopOrDup(ins, i)
            if prevIdx >= 0 && ins[prevIdx].IsLocalLoad && awaiterLocals.Contains(ins[prevIdx].LocalOrArgIndex) {
                if let field = typeNames.ResolveFieldTarget(ins[i].Token) {
                    if field.OwnerType == rawTypeName {
                        let _ = fields.Add("F:${field.FieldName}")
                    }
                }
            }
        }
        return fields
    }

    private func IsCompilerAwaiterField(inst ILInstruction, rawTypeName string, compilerAwaiterFields HashSet[string]) bool {
        if let field = typeNames.ResolveFieldTarget(inst.Token) {
            return field.OwnerType == rawTypeName && compilerAwaiterFields.Contains("F:${field.FieldName}")
        }
        return false
    }

    private func ResolveAddressSlot(inst ILInstruction, rawTypeName string) string? {
        if inst.IsLocalAddressLoad && inst.LocalOrArgIndex >= 0 {
            return "L:${inst.LocalOrArgIndex}"
        }
        if inst.OpCode == ILOpCode.Ldflda {
            if let field = typeNames.ResolveFieldTarget(inst.Token) {
                if field.OwnerType == rawTypeName {
                    return "F:${field.FieldName}"
                }
            }
        }
        return nil
    }

    private func ResolveStoreSlot(inst ILInstruction, rawTypeName string) string? {
        if inst.IsLocalStore && inst.LocalOrArgIndex >= 0 {
            return "L:${inst.LocalOrArgIndex}"
        }
        if inst.OpCode == ILOpCode.Stfld {
            if let field = typeNames.ResolveFieldTarget(inst.Token) {
                if field.OwnerType == rawTypeName {
                    return "F:${field.FieldName}"
                }
            }
        }
        return nil
    }

    private func FindPrecedingAwaiterSlot(ins []ILInstruction, callIndex int32, rawTypeName string) string? {
        var idx = callIndex - 1
        while idx >= 0 {
            let op = ins[idx].OpCode
            if op == ILOpCode.Nop || op == ILOpCode.Constrained {
                idx -= 1
                continue
            }
            return ResolveAddressSlot(ins[idx], rawTypeName)
        }
        return nil
    }

    private func SeedAwaiterState(
        index int32,
        unchecked HashSet[string],
        checked HashSet[string],
        inUnchecked []HashSet[string]?,
        inChecked []HashSet[string]?,
        visited []bool,
        queue Queue[int32]
    ) {
        if !visited[index] {
            visited[index] = true
            inUnchecked[index] = HashSet[string](unchecked, StringComparer.Ordinal)
            inChecked[index] = HashSet[string](checked, StringComparer.Ordinal)
            queue.Enqueue(index)
            return
        }
        var changed = false
        let existingUnchecked = inUnchecked[index]!!
        for slot in unchecked {
            if existingUnchecked.Add(slot) {
                changed = true
            }
        }
        // Checked slots use MUST (intersection) semantics so an awaiter is only proven checked
        // when EVERY path reaching the GetResult() call checked it.
        let existingChecked = inChecked[index]!!
        let toRemove = List[string]()
        for slot in existingChecked {
            if !checked.Contains(slot) {
                toRemove.Add(slot)
            }
        }
        for slot in toRemove {
            let _ = existingChecked.Remove(slot)
            changed = true
        }
        if changed {
            queue.Enqueue(index)
        }
    }

    private func FindPrecedingNonNopOrDup(ins []ILInstruction, index int32) int32 {
        var idx = index - 1
        while idx >= 0 {
            let op = ins[idx].OpCode
            if op != ILOpCode.Nop && op != ILOpCode.Dup {
                return idx
            }
            idx -= 1
        }
        return -1
    }

    private func SkipNopsAndDup(ins []ILInstruction, startIndex int32) int32 {
        var idx = startIndex
        while idx < ins.Length && (ins[idx].OpCode == ILOpCode.Nop || ins[idx].OpCode == ILOpCode.Dup) {
            idx += 1
        }
        return idx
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
}
