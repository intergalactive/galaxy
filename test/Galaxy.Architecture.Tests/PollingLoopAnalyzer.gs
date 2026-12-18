package Galaxy.Architecture.Tests

import Galaxy.Architecture.Metadata
import System
import System.Collections.Generic
import System.Reflection.Metadata

internal class PollingLoopAnalyzer {
    private let typeNames UninstantiatedTypeNames
    private let compilerReadiness HashSet[int32]
    private let siteKey string
    private let allowlist BlockingAllowlist
    private let matchedAllowlistKeys HashSet[string]

    internal init(
        typeNames UninstantiatedTypeNames,
        compilerReadiness HashSet[int32],
        siteKey string,
        allowlist BlockingAllowlist,
        matchedAllowlistKeys HashSet[string]
    ) {
        this.typeNames = typeNames
        this.compilerReadiness = compilerReadiness
        this.siteKey = siteKey
        this.allowlist = allowlist
        this.matchedAllowlistKeys = matchedAllowlistKeys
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

        let adjacency = BuildControlFlowGraph(ins, offsetToIndex)
        let sccs = FindStronglyConnectedComponents(count, adjacency)

        for scc in sccs {
            if !IsCycle(scc, adjacency) {
                continue
            }
            InspectCycle(scc, ins, violations)
        }
    }

    private func InspectCycle(scc List[int32], ins []ILInstruction, violations List[string]) {
        var hasAsyncSuspension = false
        var hasSubstantiveNonSpinCall = false
        let cancellationPolls = List[int32]()
        let reportedOffsets = HashSet[int32]()

        for i in scc {
            let inst = ins[i]
            if !inst.IsCall {
                continue
            }
            let target = typeNames.ResolveCallTarget(inst.Token)
            if target == nil {
                continue
            }

            if IsAsyncSuspension(target) {
                hasAsyncSuspension = true
                continue
            }

            if IsSpinWaitCall(target) {
                ReportOrAllow(inst.Offset, target, reportedOffsets, violations)
                continue
            }

            if IsTaskStatusPoll(target) {
                ReportOrAllow(inst.Offset, target, reportedOffsets, violations)
                continue
            }

            if IsAwaiterIsCompletedPoll(target) {
                if !compilerReadiness.Contains(i) {
                    ReportOrAllow(inst.Offset, target, reportedOffsets, violations)
                }
                continue
            }

            if IsCancellationPoll(target) {
                cancellationPolls.Add(i)
                continue
            }

            if !IsPureMemoryFenceOrVolatileRead(target) {
                hasSubstantiveNonSpinCall = true
            }
        }

        // Flag tight busy-wait cancellation loops (`while !ct.IsCancellationRequested { }`) that do no
        // async suspension or substantive blocking/work calls.
        if !hasAsyncSuspension && !hasSubstantiveNonSpinCall && cancellationPolls.Count > 0 {
            for idx in cancellationPolls {
                if let target = typeNames.ResolveCallTarget(ins[idx].Token) {
                    ReportOrAllow(ins[idx].Offset, target, reportedOffsets, violations)
                }
            }
        }
    }

    private func ReportOrAllow(
        offset int32,
        target CallTarget,
        reportedOffsets HashSet[int32],
        violations List[string]
    ) {
        if !reportedOffsets.Add(offset) {
            return
        }
        let targetKey = target.FullKey()
        let allowKey = "$siteKey|$targetKey"
        if allowlist.Entries.ContainsKey(allowKey) {
            let _ = matchedAllowlistKeys.Add(allowKey)
            return
        }
        violations.Add("PollingLoop: $siteKey polls $targetKey in loop at IL_${offset:X4}")
    }

    private func BuildControlFlowGraph(ins []ILInstruction, offsetToIndex Dictionary[int32, int32]) [][]int32 {
        let count = ins.Length
        let graph = [count][]int32
        for i in 0 ... count {
            let inst = ins[i]
            let op = inst.OpCode
            if op == ILOpCode.Ret || op == ILOpCode.Throw || op == ILOpCode.Rethrow ||
               op == ILOpCode.Endfinally || op == ILOpCode.Endfilter || op == ILOpCode.Jmp {
                graph[i] = Array.Empty[int32]()
                continue
            }

            let edges = List[int32]()
            if op == ILOpCode.Br || op == ILOpCode.Br_s || op == ILOpCode.Leave || op == ILOpCode.Leave_s {
                if offsetToIndex.TryGetValue(inst.BranchTarget, out let targetIdx) {
                    edges.Add(targetIdx)
                }
            } else if op == ILOpCode.Switch {
                for targetOffset in inst.SwitchTargets {
                    if offsetToIndex.TryGetValue(targetOffset, out let targetIdx) {
                        edges.Add(targetIdx)
                    }
                }
                if i + 1 < count {
                    edges.Add(i + 1)
                }
            } else if inst.BranchTarget >= 0 {
                if offsetToIndex.TryGetValue(inst.BranchTarget, out let targetIdx) {
                    edges.Add(targetIdx)
                }
                if i + 1 < count {
                    edges.Add(i + 1)
                }
            } else if i + 1 < count {
                edges.Add(i + 1)
            }
            graph[i] = edges.ToArray()
        }
        return graph
    }

    // Iterative Tarjan SCC algorithm to find all CFG cycles without recursion-depth risk.
    private func FindStronglyConnectedComponents(count int32, graph [][]int32) List[List[int32]] {
        let indices = [count]int32
        let lowlink = [count]int32
        let onStack = [count]bool
        for i in 0 ... count {
            indices[i] = -1
        }

        var nextIndex = 0
        let tarjanStack = Stack[int32]()
        let callNode = Stack[int32]()
        let callEdge = Stack[int32]()
        let components = List[List[int32]]()

        for start in 0 ... count {
            if indices[start] != -1 {
                continue
            }

            indices[start] = nextIndex
            lowlink[start] = nextIndex
            nextIndex += 1
            tarjanStack.Push(start)
            onStack[start] = true
            callNode.Push(start)
            callEdge.Push(0)

            while callNode.Count > 0 {
                let v = callNode.Peek()
                let edgeIdx = callEdge.Pop()
                let neighbors = graph[v]

                if edgeIdx < neighbors.Length {
                    callEdge.Push(edgeIdx + 1)
                    let w = neighbors[edgeIdx]
                    if indices[w] == -1 {
                        indices[w] = nextIndex
                        lowlink[w] = nextIndex
                        nextIndex += 1
                        tarjanStack.Push(w)
                        onStack[w] = true
                        callNode.Push(w)
                        callEdge.Push(0)
                    } else if onStack[w] {
                        if indices[w] < lowlink[v] {
                            lowlink[v] = indices[w]
                        }
                    }
                } else {
                    let _ = callNode.Pop()
                    if callNode.Count > 0 {
                        let parent = callNode.Peek()
                        if lowlink[v] < lowlink[parent] {
                            lowlink[parent] = lowlink[v]
                        }
                    }
                    if lowlink[v] == indices[v] {
                        let component = List[int32]()
                        for {
                            let w = tarjanStack.Pop()
                            onStack[w] = false
                            component.Add(w)
                            if w == v {
                                break
                            }
                        }
                        components.Add(component)
                    }
                }
            }
        }

        return components
    }

    private func IsCycle(scc List[int32], graph [][]int32) bool {
        if scc.Count > 1 {
            return true
        }
        if scc.Count == 1 {
            let v = scc[0]
            for neighbor in graph[v] {
                if neighbor == v {
                    return true
                }
            }
        }
        return false
    }

    private func IsAsyncSuspension(target CallTarget) bool {
        return (target.MethodName == "AwaitUnsafeOnCompleted" || target.MethodName == "AwaitOnCompleted") &&
               target.DeclaringType.StartsWith("System.Runtime.CompilerServices.", StringComparison.Ordinal)
    }

    private func IsSpinWaitCall(target CallTarget) bool {
        if target.DeclaringType == "System.Threading.Thread" &&
           (target.MethodName == "SpinWait" || target.MethodName == "Yield") {
            return true
        }
        if target.DeclaringType == "System.Threading.SpinWait" && target.MethodName == "SpinOnce" {
            return true
        }
        return false
    }

    private func IsTaskStatusPoll(target CallTarget) bool {
        if target.DeclaringType == "System.Threading.Tasks.Task" ||
           target.DeclaringType == "System.Threading.Tasks.Task`1" ||
           target.DeclaringType == "System.Threading.Tasks.ValueTask" ||
           target.DeclaringType == "System.Threading.Tasks.ValueTask`1" {
            return switch target.MethodName {
                case "get_IsCompleted" or "get_IsCompletedSuccessfully" or
                     "get_IsCanceled" or "get_IsFaulted" or "get_Status": true
                default: false
            }
        }
        return false
    }

    private func IsAwaiterIsCompletedPoll(target CallTarget) bool {
        return target.MethodName == "get_IsCompleted" &&
               target.DeclaringType.StartsWith("System.Runtime.CompilerServices.", StringComparison.Ordinal)
    }

    private func IsCancellationPoll(target CallTarget) bool {
        return target.DeclaringType == "System.Threading.CancellationToken" &&
               target.MethodName == "get_IsCancellationRequested"
    }

    private func IsPureMemoryFenceOrVolatileRead(target CallTarget) bool {
        if target.DeclaringType == "System.Threading.Volatile" && target.MethodName == "Read" {
            return true
        }
        if target.DeclaringType == "System.Threading.Thread" && target.MethodName == "MemoryBarrier" {
            return true
        }
        return false
    }
}
