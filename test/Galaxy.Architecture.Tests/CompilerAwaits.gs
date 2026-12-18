package Galaxy.Architecture.Tests

import Galaxy.Architecture.Metadata
import System
import System.Collections.Generic
import System.Reflection.Metadata

internal class CompilerAwaits {
    internal let Readiness HashSet[int32] = HashSet[int32]()
    internal let Results HashSet[int32] = HashSet[int32]()
    internal let Continuations Dictionary[int32, int32] = Dictionary[int32, int32]()

    internal init() {}

    internal init(body DecodedMethodBody, names UninstantiatedTypeNames, stateMachine string) {
        let ins = body.Instructions
        if ins.Length < 4 || ins[0].OpCode != ILOpCode.Ldarg_0 ||
           !IsMachineField(ins[1], ILOpCode.Ldfld, names, stateMachine) || !ins[2].IsLocalStore {
            return
        }
        let stateField = ins[1].Token
        let stateLocal = ins[2].LocalOrArgIndex
        let offsets = Dictionary[int32, int32]()
        for i in 0 ... ins.Length {
            offsets[ins[i].Offset] = i
        }
        let incoming = Incoming(body, offsets)
        if !LinearEntry(incoming, 1, 3) {
            return
        }
        for i in 3 ... ins.Length {
            if !ins[i].IsCall || !ins[i - 1].IsLocalAddressLoad || !ins[i - 2].IsLocalStore ||
               !ins[i - 3].IsCall || i + 1 >= ins.Length {
                continue
            }
            let local = ins[i - 1].LocalOrArgIndex
            let getAwaiter = names.ResolveCallTarget(ins[i - 3].Token)
            let ready = names.ResolveCallTarget(ins[i].Token)
            let branch = ins[i + 1]
            if ins[i - 2].LocalOrArgIndex != local || getAwaiter?.MethodName != "GetAwaiter" ||
               ready == nil || ready.MethodName != "get_IsCompleted" ||
               (branch.OpCode != ILOpCode.Brtrue && branch.OpCode != ILOpCode.Brtrue_s) ||
               !offsets.TryGetValue(branch.BranchTarget, out let join) || join <= i + 1 ||
               !LinearEntry(incoming, i - 2, i + 2) {
                continue
            }
            // A hoisted assignment pushes its destination receiver before the awaiter.
            let load = if ins[join].OpCode == ILOpCode.Ldarg_0 { join + 1 } else { join }
            if load + 1 >= ins.Length || !ins[load].IsLocalAddressLoad || ins[load].LocalOrArgIndex != local ||
               !ins[load + 1].IsCall ||
               !LinearEntry(incoming, join + 1, load + 2) ||
               (load != join && (load + 2 >= ins.Length ||
                !IsMachineField(ins[load + 2], ILOpCode.Stfld, names, stateMachine))) {
                continue
            }
            let result = names.ResolveCallTarget(ins[load + 1].Token)
            if result == nil || result.MethodName != "GetResult" || result.DeclaringType != ready.DeclaringType {
                continue
            }

            // The false edge saves this local to a compiler awaiter field, schedules with
            // the builder, and leaves; only the resume block restores and clears that field.
            for schedule in i + 2 ... join {
                if schedule < 4 || schedule + 1 >= join || !ins[schedule].IsCall ||
                   ins[schedule - 1].OpCode != ILOpCode.Ldarg_0 ||
                   !ins[schedule - 2].IsLocalAddressLoad || ins[schedule - 2].LocalOrArgIndex != local ||
                   !IsMachineField(ins[schedule - 3], ILOpCode.Ldflda, names, stateMachine) ||
                   ins[schedule - 4].OpCode != ILOpCode.Ldarg_0 {
                    continue
                }
                let scheduler = names.ResolveCallTarget(ins[schedule].Token)
                if scheduler == nil || !IsSchedule(scheduler) ||
                   !SavesAndRestores(ins, i + 2, schedule, join, local, names, stateMachine, stateField, stateLocal, incoming) ||
                   !ExitsMoveNext(ins, schedule + 1, join, offsets) {
                    continue
                }
                let _ = Readiness.Add(i)
                let _ = Results.Add(load + 1)
                Continuations[schedule] = join
                break
            }
        }
    }

    private func Incoming(body DecodedMethodBody, offsets Dictionary[int32, int32]) []HashSet[int32] {
        let ins = body.Instructions
        let incoming = [ins.Length]HashSet[int32]
        for i in 0 ... ins.Length {
            incoming[i] = HashSet[int32]()
        }
        let _ = incoming[0].Add(-1)
        for region in body.ExceptionRegions {
            let _ = incoming[offsets[region.HandlerOffset]].Add(-1)
            if region.Kind == ExceptionRegionKind.Filter {
                let _ = incoming[offsets[region.FilterOffset]].Add(-1)
            }
        }
        for i in 0 ... ins.Length {
            if offsets.TryGetValue(ins[i].BranchTarget, out let branch) {
                let _ = incoming[branch].Add(i)
            }
            for target in ins[i].SwitchTargets {
                let _ = incoming[offsets[target]].Add(i)
            }
            let op = ins[i].OpCode
            if i + 1 < ins.Length && op != ILOpCode.Br && op != ILOpCode.Br_s &&
               op != ILOpCode.Leave && op != ILOpCode.Leave_s &&
               op != ILOpCode.Ret && op != ILOpCode.Throw && op != ILOpCode.Rethrow &&
               op != ILOpCode.Endfinally && op != ILOpCode.Endfilter && op != ILOpCode.Jmp {
                let _ = incoming[i + 1].Add(i)
            }
        }
        return incoming
    }

    private func LinearEntry(incoming []HashSet[int32], first int32, end int32) bool {
        var i = first
        while i < end {
            if incoming[i].Count != 1 || !incoming[i].Contains(i - 1) {
                return false
            }
            i += 1
        }
        return true
    }

    private func PreservesLocal(ins []ILInstruction, start int32, end int32, local int32) bool {
        var i = start
        while i < end {
            if ins[i].BranchTarget >= 0 || ins[i].OpCode == ILOpCode.Switch ||
               (ins[i].LocalOrArgIndex == local && (ins[i].IsLocalStore || ins[i].IsLocalAddressLoad)) {
                return false
            }
            i += 1
        }
        return true
    }

    private func ResumeOnly(ins []ILInstruction, incoming []HashSet[int32], resume int32, stateLocal int32, state int32) bool {
        if incoming[resume].Count == 0 {
            return false
        }
        for branch in incoming[resume] {
            if branch < 3 {
                return false
            }
            let inst = ins[branch]
            let target = ins[resume].Offset
            var load = -1
            if inst.OpCode == ILOpCode.Switch && state < inst.SwitchTargets.Length &&
               inst.SwitchTargets[state] == target {
                // A shared fallthrough/case target is not a state test.
                if branch + 1 == resume {
                    return false
                }
                for n in 0 ... inst.SwitchTargets.Length {
                    if n != state && inst.SwitchTargets[n] == target {
                        return false
                    }
                }
                load = branch - 1
            } else if inst.BranchTarget == target && branch + 1 != resume {
                let op = inst.OpCode
                if state == 0 && (op == ILOpCode.Brfalse || op == ILOpCode.Brfalse_s) {
                    load = branch - 1
                } else if (op == ILOpCode.Beq || op == ILOpCode.Beq_s) && ins[branch - 1].Int32Constant() == state {
                    load = branch - 2
                } else if (op == ILOpCode.Brtrue || op == ILOpCode.Brtrue_s) && ins[branch - 1].OpCode == ILOpCode.Ceq &&
                          ins[branch - 2].Int32Constant() == state {
                    load = branch - 3
                }
            }
            if load < 3 || !ins[load].IsLocalLoad || ins[load].LocalOrArgIndex != stateLocal ||
               !LinearEntry(incoming, load + 1, branch + 1) || !EntryStateReaches(ins, incoming, load, stateLocal) {
                return false
            }
        }
        return true
    }

    private func EntryStateReaches(ins []ILInstruction, incoming []HashSet[int32], load int32, stateLocal int32) bool {
        // Walk back to the initial state load. A handler entry or a different definition is not a resume proof.
        let work = Stack[int32]()
        let seen = HashSet[int32]()
        work.Push(load)
        var reachesEntry = false
        while work.TryPop(out let i) {
            if !seen.Add(i) {
                continue
            }
            if i == 2 {
                reachesEntry = true
                continue
            }
            if i < 2 || (ins[i].LocalOrArgIndex == stateLocal && (ins[i].IsLocalStore || ins[i].IsLocalAddressLoad)) {
                return false
            }
            for pred in incoming[i] {
                work.Push(pred)
            }
        }
        return reachesEntry
    }

    private func SavesAndRestores(
        ins []ILInstruction, start int32, schedule int32, join int32, local int32,
        names UninstantiatedTypeNames, stateMachine string, stateField EntityHandle, stateLocal int32,
        incoming []HashSet[int32]
    ) bool {
        if !LinearEntry(incoming, start, schedule + 1) ||
           incoming[join].Count != 2 || !incoming[join].Contains(start - 1) || !incoming[join].Contains(join - 1) {
            return false
        }
        var saved EntityHandle = EntityHandle()
        var state = -1
        for i in start ... schedule {
            if ins[i].BranchTarget >= 0 || ins[i].OpCode == ILOpCode.Switch || ins[i].IsCall {
                return false
            }
            if (ins[i].IsLocalStore || (ins[i].IsLocalAddressLoad && i != schedule - 2)) &&
               ins[i].LocalOrArgIndex == local {
                return false
            }
            if ins[i].Token == stateField && ins[i].OpCode == ILOpCode.Stfld {
                if i < start + 2 || ins[i - 2].OpCode != ILOpCode.Ldarg_0 {
                    return false
                }
                state = ins[i - 1].Int32Constant() ?? -1
            }
            if i >= start + 2 && ins[i - 2].OpCode == ILOpCode.Ldarg_0 &&
               ins[i - 1].IsLocalLoad && ins[i - 1].LocalOrArgIndex == local &&
               IsMachineField(ins[i], ILOpCode.Stfld, names, stateMachine) {
                saved = ins[i].Token
            } else if !saved.IsNil && ins[i].Token == saved &&
                      (ins[i].OpCode == ILOpCode.Stfld || ins[i].OpCode == ILOpCode.Ldflda) {
                return false
            }
        }
        if state < 0 || saved.IsNil {
            return false
        }
        for j in schedule + 2 ... join {
            if j + 4 >= join || ins[j].OpCode != ILOpCode.Ldarg_0 ||
               ins[j + 1].OpCode != ILOpCode.Ldfld {
                continue
            }
            if ins[j + 1].Token != saved {
                continue
            }
            let store = if ins[j + 2].OpCode == ILOpCode.Dup { j + 3 } else { j + 2 }
            if !ins[store].IsLocalStore || ins[store].LocalOrArgIndex != local {
                continue
            }
            let clear = if ins[j + 2].OpCode == ILOpCode.Dup && ins[store + 1].OpCode == ILOpCode.Pop {
                store + 2
            } else {
                store + 1
            }
            let resume = if ins[j - 1].OpCode == ILOpCode.Nop && incoming[j].Count == 1 && incoming[j].Contains(j - 1) {
                j - 1
            } else { j }
            if clear + 2 < join && ins[clear].OpCode == ILOpCode.Ldarg_0 &&
               ins[clear + 1].OpCode == ILOpCode.Ldflda &&
               ins[clear + 1].Token == saved && ins[clear + 2].OpCode == ILOpCode.Initobj &&
               LinearEntry(incoming, resume + 1, join) &&
               ResumeOnly(ins, incoming, resume, stateLocal, state) &&
               PreservesLocal(ins, clear + 3, join, local) {
                return true
            }
        }
        return false
    }

    private func ExitsMoveNext(
        ins []ILInstruction, exitIndex int32, join int32, offsets Dictionary[int32, int32]
    ) bool {
        var i = exitIndex
        while i < ins.Length {
            let op = ins[i].OpCode
            if op == ILOpCode.Ret {
                return true
            }
            if op == ILOpCode.Nop {
                i += 1
            } else if (op == ILOpCode.Br || op == ILOpCode.Br_s || op == ILOpCode.Leave || op == ILOpCode.Leave_s) &&
                      offsets.TryGetValue(ins[i].BranchTarget, out let next) && next > i && next >= join {
                i = next
            } else {
                return false
            }
        }
        return false
    }

    private func IsMachineField(inst ILInstruction, op ILOpCode, names UninstantiatedTypeNames, machine string) bool {
        if inst.OpCode != op {
            return false
        }
        let field = names.ResolveFieldTarget(inst.Token)
        return field != nil && field.OwnerType == machine
    }

    private func IsSchedule(target CallTarget) bool {
        return (target.MethodName == "AwaitOnCompleted" || target.MethodName == "AwaitUnsafeOnCompleted") &&
               target.DeclaringType.StartsWith("System.Runtime.CompilerServices.Async", StringComparison.Ordinal) &&
               target.DeclaringType.Contains("MethodBuilder", StringComparison.Ordinal)
    }
}
