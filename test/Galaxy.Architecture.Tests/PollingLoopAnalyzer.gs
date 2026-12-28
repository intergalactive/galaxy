package Galaxy.Architecture.Tests

import Galaxy.Architecture.Metadata
import System
import System.Collections.Generic
import System.Linq
import System.Reflection.Metadata

internal class PollingLoopAnalyzer {
    private const MaxRoutesPerInstruction int32 = 64

    private class Node {
        internal let Index int32
        internal let Unwind []IlDestination
        internal let Edges List[int32] = List[int32]()

        internal init(index int32, unwind []IlDestination) {
            Index = index
            Unwind = unwind
        }
    }

    private let typeNames UninstantiatedTypeNames
    private let awaits CompilerAwaits
    private let siteKey string
    private let allowlist BlockingAllowlist
    private let matchedAllowlistKeys HashSet[string]

    internal init(
        typeNames UninstantiatedTypeNames,
        awaits CompilerAwaits,
        siteKey string,
        allowlist BlockingAllowlist,
        matchedAllowlistKeys HashSet[string]
    ) {
        this.typeNames = typeNames
        this.awaits = awaits
        this.siteKey = siteKey
        this.allowlist = allowlist
        this.matchedAllowlistKeys = matchedAllowlistKeys
    }

    internal func Analyze(body DecodedMethodBody, flow IlExceptionFlow, violations List[AsyncFinding]) {
        let ins = body.Instructions
        let count = ins.Length
        if count == 0 {
            return
        }

        let targets = [count]CallTarget?
        var anyPoll = false
        for i in 0 ... count {
            if ins[i].IsCall {
                if let target = typeNames.ResolveCallTarget(ins[i].Token) {
                    targets[i] = target
                    anyPoll = anyPoll || IsCancellationPoll(target) || IsStrictPoll(i, target)
                }
            }
        }
        if !anyPoll {
            return
        }
        let nodes = BuildControlFlowGraph(ins, flow)
        if nodes == nil {
            violations.Add(AsyncFinding("PollingLoop: $siteKey cannot prove absence of polling after complex exception routing", "complex-routing"))
            return
        }
        let adjacency = [nodes.Count][]int32
        let withoutWork = [nodes.Count][]int32
        var reachableFilter = false
        for i in 0 ... nodes.Count {
            let node = nodes[i]
            reachableFilter = reachableFilter || flow.FilterOffsets.Contains(ins[node.Index].Offset)
            adjacency[i] = node.Edges.ToArray()
            withoutWork[i] = adjacency[i]
            if let target = targets[node.Index] {
                if awaits.Continuations.ContainsKey(node.Index) ||
                   (!IsCancellationObservation(target) && !IsStrictPoll(node.Index, target) &&
                    !IsAwaiterIsCompletedPoll(target) && !IsAwaitPreparation(target) &&
                    !IsMemoryFenceOrAtomicRead(target)) {
                    withoutWork[i] = Array.Empty[int32]()
                }
            }
        }
        let cycles = FindStronglyConnectedComponents(nodes.Count, adjacency)
        if reachableFilter && cycles.Any(component -> IsCycle(component, adjacency)) {
            violations.Add(AsyncFinding("PollingLoop: $siteKey cannot prove absence of polling after exception filter rejection", "filter-rejection"))
        }
        let reported = HashSet[int32]()
        ReportCycles(cycles, adjacency, nodes, ins, targets, false, reported, violations)
        ReportCycles(FindStronglyConnectedComponents(nodes.Count, withoutWork), withoutWork, nodes, ins, targets, true, reported, violations)
    }

    private func ReportCycles(
        components List[List[int32]], graph [][]int32, nodes List[Node], ins []ILInstruction, targets []CallTarget?,
        cancellationOnly bool, reported HashSet[int32], violations List[AsyncFinding]
    ) {
        for scc in components {
            if IsCycle(scc, graph) {
                for id in scc {
                    let index = nodes[id].Index
                    if let target = targets[index] {
                        if (if cancellationOnly { IsCancellationPoll(target) } else { IsStrictPoll(index, target) }) {
                            ReportOrAllow(ins[index].Offset, target, reported, violations)
                        }
                    }
                }
            }
        }
    }

    private func IsStrictPoll(index int32, target CallTarget) bool ->
        IsSpinWaitCall(target) || IsTaskStatusPoll(target) ||
        (IsAwaiterIsCompletedPoll(target) && !awaits.Readiness.Contains(index))

    private func ReportOrAllow(
        offset int32,
        target CallTarget,
        reportedOffsets HashSet[int32],
        violations List[AsyncFinding]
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
        violations.Add(AsyncFinding("PollingLoop: $siteKey polls $targetKey in loop at IL_${offset:X4}", "polls", offset))
    }

    private func BuildControlFlowGraph(ins []ILInstruction, flow IlExceptionFlow) List[Node]? {
        let count = ins.Length
        let graph = List[Node]()
        let ids = [count]Dictionary[string, int32]?
        let _ = AddNode(graph, ids, 0, Array.Empty[IlDestination]())
        let ignoreHandlers = HashSet[int32]()
        var k = 0
        while k < graph.Count {
            let node = graph[k]
            k += 1
            let i = node.Index
            let inst = ins[i]
            let op = inst.OpCode
            if flow.MayThrow(inst) {
                for route in flow.Raise(inst.Offset, flow.ThrownType(i), false, ignoreHandlers) {
                    let (exitsCleanup, staysInCleanup) = flow.CleanupExit(inst.Offset, route)
                    if exitsCleanup && staysInCleanup && node.Unwind.Length > 0 {
                        return nil
                    }
                    let tail = if !exitsCleanup && staysInCleanup { node.Unwind } else { Array.Empty[IlDestination]() }
                    if !Follow(graph, ids, node, flow, route, tail) {
                        return nil
                    }
                }
            }
            if op == ILOpCode.Leave || op == ILOpCode.Leave_s {
                if !Follow(graph, ids, node, flow, flow.Leave(inst.Offset, inst.BranchTarget), node.Unwind) {
                    return nil
                }
                continue
            }
            if op == ILOpCode.Endfinally || op == ILOpCode.Endfilter {
                if node.Unwind.Length > 0 && !Follow(graph, ids, node, flow, node.Unwind, Array.Empty[IlDestination]()) {
                    return nil
                }
                continue
            }
            if op == ILOpCode.Ret || op == ILOpCode.Throw || op == ILOpCode.Rethrow ||
               op == ILOpCode.Jmp {
                continue
            }

            let edges = List[int32]()
            if awaits.Continuations.TryGetValue(i, out let resume) {
                edges.Add(resume)
            } else if op == ILOpCode.Switch {
                for targetOffset in inst.SwitchTargets {
                    if flow.Offsets.TryGetValue(targetOffset, out let targetIdx) {
                        edges.Add(targetIdx)
                    }
                }
                if i + 1 < count {
                    edges.Add(i + 1)
                }
            } else if inst.BranchTarget >= 0 {
                if flow.Offsets.TryGetValue(inst.BranchTarget, out let targetIdx) {
                    edges.Add(targetIdx)
                }
                if i + 1 < count && op != ILOpCode.Br && op != ILOpCode.Br_s {
                    edges.Add(i + 1)
                }
            } else if i + 1 < count {
                edges.Add(i + 1)
            }
            for dest in edges {
                let id = AddNode(graph, ids, dest, node.Unwind)
                if id < 0 {
                    return nil
                }
                node.Edges.Add(id)
            }
        }

        return graph
    }

    private func AddNode(graph List[Node], ids []Dictionary[string, int32]?, index int32, unwind []IlDestination) int32 {
        let routes = ids[index] ?? Dictionary[string, int32](StringComparer.Ordinal)
        ids[index] = routes
        let parts = [unwind.Length]int32
        for i in 0 ... unwind.Length {
            parts[i] = unwind[i].Index
        }
        let key = string.Join(",", parts)
        if routes.TryGetValue(key, out let id) {
            return id
        }
        if routes.Count >= MaxRoutesPerInstruction || unwind.Length >= MaxRoutesPerInstruction {
            return -1
        }
        let newId = graph.Count
        routes.Add(key, newId)
        graph.Add(Node(index, unwind))
        return newId
    }

    private func Follow(
        graph List[Node], ids []Dictionary[string, int32]?, node Node, flow IlExceptionFlow,
        route []IlDestination, tail []IlDestination
    ) bool {
        let dest = route[0].Index
        if dest >= 0 {
            let id = AddNode(graph, ids, dest, flow.ContinueRoute(route, tail))
            if id < 0 {
                return false
            }
            node.Edges.Add(id)
        }
        return true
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
               (target.MethodName == "get_IsCancellationRequested" || target.MethodName == "ThrowIfCancellationRequested")
    }

    private func IsCancellationObservation(target CallTarget) bool ->
        (target.DeclaringType == "System.Threading.CancellationToken" ||
         target.DeclaringType == "System.Threading.CancellationTokenSource") &&
        (target.MethodName.StartsWith("get_", StringComparison.Ordinal) || IsCancellationPoll(target))

    private func IsAwaitPreparation(target CallTarget) bool {
        if target.MethodName != "GetAwaiter" && target.MethodName != "ConfigureAwait" {
            return false
        }
        return switch target.DeclaringType {
            case "System.Threading.Tasks.Task" or "System.Threading.Tasks.Task`1" or
                 "System.Threading.Tasks.ValueTask" or "System.Threading.Tasks.ValueTask`1": true
            case "System.Runtime.CompilerServices.ConfiguredTaskAwaitable" or
                 "System.Runtime.CompilerServices.ConfiguredTaskAwaitable`1" or
                 "System.Runtime.CompilerServices.ConfiguredValueTaskAwaitable" or
                 "System.Runtime.CompilerServices.ConfiguredValueTaskAwaitable`1": target.MethodName == "GetAwaiter"
            default: false
        }
    }

    private func IsMemoryFenceOrAtomicRead(target CallTarget) bool {
        if (target.DeclaringType == "System.Threading.Volatile" || target.DeclaringType == "System.Threading.Interlocked") &&
           target.MethodName == "Read" {
            return true
        }
        if target.DeclaringType == "System.Threading.Thread" && target.MethodName == "MemoryBarrier" {
            return true
        }
        return false
    }
}
