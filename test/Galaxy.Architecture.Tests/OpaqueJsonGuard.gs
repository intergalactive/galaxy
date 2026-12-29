package Galaxy.Architecture.Tests

import Galaxy.Architecture.Metadata
import System
import System.Collections.Generic
import System.Linq
import System.Reflection
import System.Reflection.Emit
import System.Reflection.Metadata

// Key is nil when a closure has no stable creator path; such findings cannot be suppressed.
internal data class OpaqueJsonFinding(Rule string, Key string?, Location string) {
    internal func Report() string -> if Key == nil { "$Rule: $Location [no stable suppression key]" } else {
        "$Rule: $Location [suppression key: $Key]"
    }
}

// Flags JSON decoding that can change or reject opaque payloads (ADR-0026, ADR-0207).
internal class OpaqueJsonGuard {
    shared {
        internal const DefaultParseDepth string = "DefaultParseDepth"
        internal const DecodesOpaqueJson string = "DecodesOpaqueJson"

        // Types that copy opaque provider history, tool arguments, metadata or extension payloads.
        // Their decoding calls need a reviewed reason; modeled fields elsewhere are not flagged.
        internal let ProductOpaqueOwners IReadOnlySet[string] = HashSet[string](StringComparer.Ordinal){
            "Galaxy.Contracts.ContractWire",
            "Galaxy.Runtime.Core.ExternalToolDefinitions",
            "Galaxy.Runtime.Core.ExternalToolRpc",
            "Galaxy.Runtime.Core.Providers.ChatRequestOptions",
            "Galaxy.Runtime.Core.Providers.HistoryPreparation",
            "Galaxy.Runtime.Core.Providers.ModelVisibleJson",
            "Galaxy.Runtime.Core.Providers.ProviderRequestJson",
            "Galaxy.Runtime.Core.Providers.ResponsesRequestOptions",
            "Galaxy.Runtime.Core.Providers.ToolSchemas",
            "Galaxy.Runtime.Core.SessionPreparation",
            "Galaxy.Runtime.Tools.ToolMetadata",
            "Galaxy.Shared.ToolArgumentJson"
        }

        private let opCodes Dictionary[ILOpCode, OpCode] = ReadOpCodes()

        private func ReadOpCodes() Dictionary[ILOpCode, OpCode] {
            let result = Dictionary[ILOpCode, OpCode]()
            for field in typeof(OpCodes).GetFields(BindingFlags.Public | BindingFlags.Static) {
                if field.GetValue(nil) is OpCode op {
                    result[ILOpCode(int32(op.Value) & 0xffff)] = op
                }
            }
            return result
        }

        internal func Check(image ManagedAssembly, opaqueOwners IReadOnlySet[string]) []OpaqueJsonFinding {
            let findings = List[OpaqueJsonFinding]()
            let resolver = UninstantiatedTypeNames(image)
            let signatures = SignatureNames(image, true)
            let stateMachines = resolver.MapAsyncStateMachines(signatures)
            let closures = ClosureSuppressionKeys(image, signatures, resolver, stateMachines)
            for handle in image.Metadata.MethodDefinitions {
                let method = image.Metadata.GetMethodDefinition(handle)
                let owner = image.TypeName(image.Metadata.GetTypeDefinition(method.GetDeclaringType()))
                let name = image.Metadata.GetString(method.Name)
                let origin = if name == "MoveNext" && stateMachines.TryGetValue(owner, out let site) { site } else { nil }
                let keyOwner = origin?.TypeName ?? owner
                let opaque = opaqueOwners.Contains(keyOwner.Split('+', 2)[0])
                let body = ILDecoder.Decode(image, method)
                if body == nil { continue }
                let logical = origin ?? MethodOrigin(owner, name, resolver.FormatMethodSignature(method), nil)
                // Compiler closure names carry an assembly-wide counter; key lambdas by creator path and body (ADR-0177).
                let isLambda = ClosureSuppressionKeys.IsLambda(logical)
                var keySite string? = if isLambda { nil } else { "$keyOwner|${logical.MethodKey()}" }
                var keyResolved = !isLambda
                let instructions = body.Instructions
                let flow = IlExceptionFlow(body, image.Metadata)
                let ordinals = Dictionary[string, int32](StringComparer.Ordinal)
                for i in 0 ... instructions.Length {
                    let instruction = instructions[i]
                    if !instruction.IsCall { continue }
                    let call = resolver.ResolveCallInfo(instruction.OpCode, instruction.Token)
                    if call == nil { continue }
                    var rule string? = nil
                    if let options = OptionsParameter(call) {
                        if DefaultsDepth(resolver, instructions, flow, i, call, options) { rule = DefaultParseDepth }
                    } else if opaque && Decodes(call.Target) {
                        rule = DecodesOpaqueJson
                    }
                    if let found = rule {
                        if !keyResolved {
                            let full = MethodOrigin(logical.TypeName, logical.MethodName, logical.Signature,
                                logical.FullSignature ?? signatures.FullMethod(method))
                            keySite = closures.TryCreate(full, method, body)
                            keyResolved = true
                        }
                        let callee = call.Target.FullKey()
                        let identity = "$found|$callee"
                        let _ = ordinals.TryGetValue(identity, out let count)
                        ordinals[identity] = count + 1
                        let key = if keySite == nil { nil } else { "$found|${image.Name}|$keySite|$callee#${count + 1}" }
                        findings.Add(OpaqueJsonFinding(found, key,
                            "${image.Name}: $owner::$name calls $callee at IL_${instruction.Offset:X4}"))
                    }
                }
            }
            return findings.ToArray()
        }

        // Returns the options type and its depth from the top of the stack for a call that parses with depth options.
        private func OptionsParameter(call CallInfo) (string, int32)? {
            let target = call.Target
            let parses = switch target.DeclaringType {
                case "System.Text.Json.JsonDocument" or "System.Text.Json.Nodes.JsonNode":
                    target.MethodName is "Parse" or "ParseAsync"
                case "System.Text.Json.JsonElement": target.MethodName == "Parse"
                case "System.Text.Json.Utf8JsonReader" or "System.Text.Json.JsonReaderState": target.MethodName == ".ctor"
                default: false
            }
            if !parses { return nil }
            var operand = 0
            while call.ParameterFromTop(operand) != nil {
                let parameter = call.ParameterFromTop(operand)!!.Name
                if parameter is "System.Text.Json.JsonDocumentOptions" or "System.Text.Json.JsonReaderOptions" {
                    return (parameter, operand)
                }
                operand++
            }
            return nil
        }

        private func Decodes(target CallTarget) bool -> switch target.DeclaringType {
            case "System.Text.Json.JsonProperty": target.MethodName is "get_Name" or "WriteTo"
            case "System.Text.Json.JsonElement": target.MethodName is "GetString" or "WriteTo"
            default: false
        }

        // True when the options value is initialized in this body without setting MaxDepth. Options loaded from
        // fields, arguments or calls are trusted, as are compile-time literal inputs that cannot exceed the limit.
        private func DefaultsDepth(
            resolver UninstantiatedTypeNames, instructions []ILInstruction, flow IlExceptionFlow,
            index int32, call CallInfo, options (string, int32)
        ) bool {
            let (optionsType, operand) = options
            var inputOperand = 0
            while call.ParameterFromTop(inputOperand + 1) != nil { inputOperand++ }
            let input = Producer(resolver, instructions, flow, index, inputOperand)
            if input >= 0 && instructions[input].OpCode == ILOpCode.Ldstr { return false }
            let producer = Producer(resolver, instructions, flow, index, operand)
            if producer < 0 { return false }
            var load = instructions[producer]
            var field = if load.OpCode == ILOpCode.Ldfld { resolver.ResolveFieldName(load.Token) } else { nil }
            if !load.IsLocalLoad && field == nil { return false }
            // Object initializers build the value in a temporary and copy it into the slot passed to the call,
            // so copies are followed back and setters on any slot in the chain count.
            let slots = List[(ILInstruction, string?)]()
            slots.Add((load, field))
            var j = producer - 1
            while j >= 0 {
                let inst = instructions[j]
                if Stores(resolver, inst, load, field) {
                    let source = Producer(resolver, instructions, flow, j, 0)
                    if source < 0 { return false }
                    let copy = instructions[source]
                    let copyField = if copy.OpCode == ILOpCode.Ldfld { resolver.ResolveFieldName(copy.Token) } else { nil }
                    if !copy.IsLocalLoad && copyField == nil { return false }
                    load = copy
                    field = copyField
                    slots.Add((load, field))
                    j = source - 1
                    continue
                }
                if inst.OpCode == ILOpCode.Initobj && j > 0 && resolver.TypeName(inst.Token) == optionsType &&
                    Addresses(resolver, instructions[j - 1], load, field) {
                    for k in (j + 1) ... index {
                        let setter = instructions[k]
                        if !setter.IsCall { continue }
                        if let info = resolver.ResolveCallInfo(setter.OpCode, setter.Token) {
                            if info.Target.DeclaringType == optionsType && info.Target.MethodName == "set_MaxDepth" {
                                let receiver = Producer(resolver, instructions, flow, k, 1)
                                if receiver < 0 { return false }
                                for (slotLoad, slotField) in slots {
                                    if Addresses(resolver, instructions[receiver], slotLoad, slotField) { return false }
                                }
                            }
                        }
                    }
                    return true
                }
                j--
            }
            return false
        }

        private func Addresses(resolver UninstantiatedTypeNames, inst ILInstruction, load ILInstruction, field string?) bool ->
            if let name = field { inst.OpCode == ILOpCode.Ldflda && resolver.ResolveFieldName(inst.Token) == name }
            else { inst.IsLocalAddressLoad && inst.LocalOrArgIndex == load.LocalOrArgIndex }

        private func Stores(resolver UninstantiatedTypeNames, inst ILInstruction, load ILInstruction, field string?) bool ->
            if let name = field { inst.OpCode == ILOpCode.Stfld && resolver.ResolveFieldName(inst.Token) == name }
            else { inst.IsLocalStore && inst.LocalOrArgIndex == load.LocalOrArgIndex }

        // Finds the straight-line instruction that pushed the call operand at the given depth, or -1.
        private func Producer(
            resolver UninstantiatedTypeNames, instructions []ILInstruction, flow IlExceptionFlow, index int32, operand int32
        ) int32 {
            var depth = operand
            var i = index
            while i > 0 && !flow.Entries.Contains(instructions[i].Offset) {
                let previous = instructions[i - 1]
                let op = opCodes[previous.OpCode]
                if op.FlowControl != FlowControl.Next && op.FlowControl != FlowControl.Call &&
                   op.OpCodeType != OpCodeType.Prefix {
                    return -1
                }
                var pushes = 0
                var pops = 0
                if previous.IsCall || previous.OpCode == ILOpCode.Calli {
                    let info = resolver.ResolveCallInfo(previous.OpCode, previous.Token)
                    if info == nil { return -1 }
                    pushes = if info.PushesResult { 1 } else { 0 }
                    pops = info.PopCount + (if previous.OpCode == ILOpCode.Calli { 1 } else { 0 })
                } else {
                    if op.StackBehaviourPop == StackBehaviour.Varpop || op.StackBehaviourPush == StackBehaviour.Varpush {
                        return -1
                    }
                    pushes = if op.StackBehaviourPush == StackBehaviour.Push0 { 0 }
                        else if op.StackBehaviourPush == StackBehaviour.Push1_push1 { 2 } else { 1 }
                    pops = PopCount(op.StackBehaviourPop)
                }
                i--
                if depth < pushes {
                    if previous.OpCode != ILOpCode.Dup { return i }
                    depth = 0
                } else {
                    depth = depth - pushes + pops
                }
            }
            return -1
        }

        private func PopCount(behavior StackBehaviour) int32 {
            return switch behavior {
                case StackBehaviour.Pop0: 0
                case StackBehaviour.Pop1 or StackBehaviour.Popi or StackBehaviour.Popref: 1
                case StackBehaviour.Pop1_pop1 or StackBehaviour.Popi_pop1 or StackBehaviour.Popi_popi or
                     StackBehaviour.Popi_popi8 or StackBehaviour.Popi_popr4 or StackBehaviour.Popi_popr8 or
                     StackBehaviour.Popref_pop1 or StackBehaviour.Popref_popi: 2
                default: 3
            }
        }
    }
}

internal class OpaqueJsonSuppressions {
    shared {
        internal let Header []string = []string{
            "# Reviewed opaque-JSON guardrail findings (ADR-0207): one '<suppression key> | <reason>' per line.",
            "# Set GALAXY_REGENERATE_OPAQUE_JSON_SUPPRESSIONS=1 and run OpaqueJsonGuardTests.ProductAssembliesMatchReviewedSuppressions",
            "# to write artifacts/opaque-json-suppressions.candidate.txt. Fix genuine violations; review blank reasons",
            "# and removals before replacing this file. Keep entries sorted ordinally."
        }

        internal func Apply(findings []OpaqueJsonFinding, lines []string) []string {
            let remaining = List[string]()
            let entries = ReadEntries(lines, remaining)
            let keys = List[string](entries.Keys)
            keys.Sort(StringComparer.Ordinal)
            if !entries.Keys.SequenceEqual(keys) {
                remaining.Add("Opaque JSON suppressions must be sorted by key (ordinal).")
            }
            let counts = CountKeys(findings)
            for finding in findings {
                if finding.Key == nil || !entries.ContainsKey(finding.Key) || counts[finding.Key] != 1 {
                    remaining.Add(finding.Report())
                }
            }
            for key in keys {
                if !counts.TryGetValue(key, out let count) {
                    remaining.Add("StaleOpaqueJsonSuppression: $key")
                } else if count > 1 {
                    remaining.Add("AmbiguousOpaqueJsonSuppression: $key matches $count findings")
                }
            }
            return remaining.ToArray()
        }

        internal func Candidate(findings []OpaqueJsonFinding, lines []string) []string {
            let errors = List[string]()
            let entries = ReadEntries(lines, errors)
            if errors.Count != 0 {
                throw InvalidOperationException(string.Join("\n", errors))
            }
            let counts = CountKeys(findings)
            let candidates = SortedDictionary[string, string](StringComparer.Ordinal)
            for finding in findings {
                if let key = finding.Key {
                    if counts[key] == 1 {
                        candidates.Add(key, if entries.TryGetValue(key, out let reason) { reason } else { "" })
                    }
                }
            }
            let result = List[string](Header)
            for entry in candidates {
                result.Add("${entry.Key} | ${entry.Value}")
            }
            return result.ToArray()
        }

        private func ReadEntries(lines []string, errors List[string]) Dictionary[string, string] {
            let entries = Dictionary[string, string](StringComparer.Ordinal)
            for i in 0 ... lines.Length {
                let line = lines[i].TrimStart()
                if string.IsNullOrWhiteSpace(line) || line.StartsWith("#", StringComparison.Ordinal) {
                    continue
                }
                let separator = line.IndexOf(" | ", StringComparison.Ordinal)
                if separator < 0 {
                    errors.Add("Opaque JSON suppression line ${i + 1}: expected '<suppression key> | <reason>'")
                    continue
                }
                let key = line.Substring(0, separator).Trim()
                let reason = line.Substring(separator + 3).Trim()
                if key.Length == 0 || reason.Length == 0 {
                    errors.Add("Opaque JSON suppression line ${i + 1}: key and reason are required")
                } else if !IsReviewedReason(reason) {
                    errors.Add("Opaque JSON suppression line ${i + 1}: reason must not be a placeholder; " +
                        "use 'tracked by #<number>: <reason>' for a known violation")
                } else if !entries.TryAdd(key, reason) {
                    errors.Add("Opaque JSON suppression line ${i + 1}: duplicate key '$key'")
                }
            }
            return entries
        }

        // A known violation names its tracking issue; placeholders such as TODO or #issue-N are not reviewed.
        private func IsReviewedReason(reason string) bool {
            if reason.Contains("TODO", StringComparison.OrdinalIgnoreCase) ||
                reason.Contains("#issue", StringComparison.OrdinalIgnoreCase) {
                return false
            }
            let prefix = "tracked by #"
            if !reason.StartsWith(prefix, StringComparison.Ordinal) {
                return true
            }
            let colon = reason.IndexOf(": ", prefix.Length, StringComparison.Ordinal)
            if colon <= prefix.Length || reason.Substring(colon + 2).Trim().Length == 0 {
                return false
            }
            for i in prefix.Length ... colon {
                if !char.IsAsciiDigit(reason[i]) {
                    return false
                }
            }
            return true
        }

        private func CountKeys(findings []OpaqueJsonFinding) Dictionary[string, int32] {
            let counts = Dictionary[string, int32](StringComparer.Ordinal)
            for finding in findings {
                if let key = finding.Key {
                    let _ = counts.TryGetValue(key, out let count)
                    counts[key] = count + 1
                }
            }
            return counts
        }
    }
}
