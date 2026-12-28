package Galaxy.Architecture.Tests

import Galaxy.Architecture.Metadata
import System
import System.Collections.Generic
import System.Linq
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

internal data class AsyncDiagnostic(Text string, Key string?, LegacyKey string? = nil) {
    internal func Report() string -> if Key == nil { Text } else { "$Text [suppression key: $Key]" }
}

internal data class AsyncFinding(Text string, Event string, Offset int32? = nil)

internal class AsyncDiscipline {
    shared {
        internal func CheckDiagnostics(assemblies []ManagedAssembly, allowlist BlockingAllowlist) []AsyncDiagnostic {
            let violations = List[AsyncDiagnostic]()
            for error in allowlist.FormatErrors {
                violations.Add(AsyncDiagnostic(error, nil))
            }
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
                violations.Add(AsyncDiagnostic("StaleBlockingAllowlist: $key", nil))
            }
            return violations.ToArray()
        }

        internal func CheckAssembly(assembly ManagedAssembly, allowlist BlockingAllowlist) []string {
            return CheckDiagnostics([]ManagedAssembly{assembly}, allowlist).Select(v -> v.Text).ToArray()
        }

        internal func CheckAsyncMethod(assembly ManagedAssembly, owner string, method string) []string {
            return AsyncDiscipline(assembly, BlockingAllowlist.Empty(), HashSet[string](StringComparer.Ordinal))
                .Run(owner, method).Select(v -> v.Text).ToArray()
        }
    }

    private let assembly ManagedAssembly
    private let reader MetadataReader
    private let typeNames UninstantiatedTypeNames
    private let signatures SignatureNames
    private let stateMachines Dictionary[string, MethodOrigin]
    private let closures ClosureSuppressionKeys
    private let allowlist BlockingAllowlist
    private let matchedAllowlistKeys HashSet[string]

    private init(assembly ManagedAssembly, allowlist BlockingAllowlist, matchedAllowlistKeys HashSet[string]) {
        this.assembly = assembly
        reader = assembly.Metadata
        typeNames = UninstantiatedTypeNames(assembly)
        signatures = SignatureNames(assembly, true)
        stateMachines = typeNames.MapAsyncStateMachines(signatures)
        closures = ClosureSuppressionKeys(assembly, signatures, typeNames, stateMachines)
        this.allowlist = allowlist
        this.matchedAllowlistKeys = matchedAllowlistKeys
    }

    private func Run(asyncOwner string? = nil, asyncMethod string? = nil) []AsyncDiagnostic {
        let findings = List[AsyncDiagnostic]()
        var checkedAsyncBody = false
        for typeHandle in reader.TypeDefinitions {
            let typeDef = reader.GetTypeDefinition(typeHandle)
            let rawTypeName = assembly.TypeName(typeDef)
            if asyncOwner != nil && (!stateMachines.TryGetValue(rawTypeName, out let origin) ||
                origin.TypeName != asyncOwner || origin.MethodName != asyncMethod) {
                continue
            }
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
                if asyncOwner != nil {
                    if !isMoveNext { continue }
                    checkedAsyncBody = true
                }
                let site = ResolveLogicalSite(rawTypeName, rawMethodName, rawSignature, isMoveNext)
                let siteKey = SiteKey(site)
                let violations = List[AsyncFinding]()
                if isMoveNext && IsAsyncVoid(typeDef) {
                    violations.Add(AsyncFinding("AsyncVoid: $siteKey has no task for its owner to await", "no-owner-task"))
                }
                let awaits = if isMoveNext { CompilerAwaits(body, typeNames, rawTypeName) } else { CompilerAwaits() }
                let flow = IlExceptionFlow(body, reader)

                let discardAnalyzer = DiscardedTaskAnalyzer(typeNames, rawTypeName, isMoveNext, siteKey)
                discardAnalyzer.Analyze(body, flow, awaits, violations)

                CheckBlockingWaits(siteKey, body, awaits, violations)

                let pollingAnalyzer = PollingLoopAnalyzer(typeNames, awaits, siteKey, allowlist, matchedAllowlistKeys)
                pollingAnalyzer.Analyze(body, flow, violations)

                if isMoveNext {
                    let lockAnalyzer = SyncLockAnalyzer(typeNames, siteKey, rawTypeName)
                    lockAnalyzer.Analyze(body, flow, violations)
                }
                if violations.Count > 0 {
                    AddDiagnostics(violations, findings, site, methodHandle, methodDef, body, flow, isMoveNext)
                }
            }
        }
        if asyncOwner != nil && !checkedAsyncBody {
            throw InvalidOperationException("No async body for $asyncOwner::$asyncMethod in ${assembly.Name}.")
        }
        return findings.ToArray()
    }

    private func AddDiagnostics(
        violations List[AsyncFinding], findings List[AsyncDiagnostic], site MethodOrigin,
        handle MethodDefinitionHandle, method MethodDefinition,
        decoded DecodedMethodBody, flow IlExceptionFlow, isMoveNext bool
    ) {
        let signature = site.FullSignature ?? signatures.FullMethod(method)
        let fullSite = MethodOrigin(site.TypeName, site.MethodName, site.Signature, signature)
        let isLambda = ClosureSuppressionKeys.IsLambda(site)
        let origin = if isLambda {
            closures.TryCreate(fullSite, method, decoded)
        } else if closures.IsGenerated(fullSite) && !closures.IsResolvedEntryAdapter(fullSite, handle, decoded) {
            nil
        } else {
            "${site.TypeName}|${site.MethodName}$signature"
        }
        let body = if isMoveNext { "async" } else { "body" }
        let callSites = Dictionary[int32, string]()
        if origin != nil && !isLambda {
            let targets = Dictionary[int32, string]()
            let byTarget = Dictionary[string, List[int32]](StringComparer.Ordinal)
            for i in 0 ... decoded.Instructions.Length {
                let instruction = decoded.Instructions[i]
                if instruction.IsCall {
                    if let target = signatures.CallSiteMethod(instruction.Token) {
                        targets.Add(instruction.Offset, target)
                        if byTarget.TryGetValue(target, out let sites) {
                            sites.Add(i)
                        } else {
                            byTarget.Add(target, List[int32]([]int32{i}))
                        }
                    }
                }
            }
            let fingerprints = RepeatedCallSiteFingerprint(assembly, typeNames, closures)
            let done = HashSet[string](StringComparer.Ordinal)
            for violation in violations {
                if let offset = violation.Offset {
                    if targets.TryGetValue(offset, out let target) && done.Add(target) {
                        let sites = byTarget[target]
                        if sites.Count == 1 {
                            callSites.Add(offset, "call:$target#1")
                            continue
                        }
                        // A currently safe call can collide too: count every site of this callee.
                        let hashes = sites.Select(i -> fingerprints.Create(method, decoded, flow, i)).ToArray()
                        let counts = Dictionary[string, int32](StringComparer.Ordinal)
                        for hash in hashes {
                            let _ = NextOrdinal(counts, hash)
                        }
                        for ordinal in 0 ... sites.Count {
                            let callOffset = decoded.Instructions[sites[ordinal]].Offset
                            let hash = hashes[ordinal]
                            let collision = if counts[hash] > 1 { "@IL_${callOffset:X4}" } else { "" }
                            callSites.Add(callOffset, "call:$target#${ordinal + 1}@$hash$collision")
                        }
                    }
                }
            }
        }
        let discriminator = Dictionary[string, int32](StringComparer.Ordinal)
        let legacy = Dictionary[string, int32](StringComparer.Ordinal)
        for violation in violations.OrderBy(v -> v.Offset ?? -1).ThenBy(v -> v.Text, StringComparer.Ordinal) {
            let id = violation.Text.Substring(0, violation.Text.IndexOf(':'))
            // Only colliding call fingerprints need offsets in active keys.
            let location = if let offset = violation.Offset { "IL_${offset:X4}" } else { "method" }
            let diagnosticSite = "$id:$location"
            let legacyOrdinal = NextOrdinal(legacy, diagnosticSite)
            let anchor = if let offset = violation.Offset {
                if callSites.TryGetValue(offset, out let callSite) { callSite } else { "site" }
            } else { "method" }
            let identity = "$id:$anchor:${violation.Event}"
            let ordinal = NextOrdinal(discriminator, identity)
            let key = if origin == nil { nil } else { "$id|${assembly.Name}|$origin|$body:$anchor:${violation.Event}:$ordinal" }
            let legacyKey = if origin == nil { nil } else { "$id|${assembly.Name}|$origin|$body:$location:$legacyOrdinal" }
            findings.Add(AsyncDiagnostic(violation.Text, key, legacyKey))
        }
    }

    private func NextOrdinal(counts Dictionary[string, int32], identity string) int32 {
        let _ = counts.TryGetValue(identity, out let previous)
        let ordinal = previous + 1
        counts[identity] = ordinal
        return ordinal
    }

    private func IsAsyncVoid(typeDef TypeDefinition) bool {
        for fieldHandle in typeDef.GetFields() {
            let field = reader.GetFieldDefinition(fieldHandle)
            let fieldType = field.DecodeSignature[ResolvedType, GenericTypeContext](typeNames, GenericTypeContext.Empty)
            if fieldType.Name == "System.Runtime.CompilerServices.AsyncVoidMethodBuilder" {
                return true
            }
        }
        return false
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
        return MethodOrigin(rawTypeName, rawMethodName, rawSignature, nil)
    }

    private func SiteKey(site MethodOrigin) string -> "${assembly.Name}|${site.TypeName}|${site.MethodKey()}"

    private func CheckBlockingWaits(
        siteKey string,
        body DecodedMethodBody,
        awaits CompilerAwaits,
        violations List[AsyncFinding]
    ) {
        let ins = body.Instructions
        for i in 0 ... ins.Length {
            let inst = ins[i]
            if !inst.IsCall {
                continue
            }
            let target = typeNames.ResolveCallTarget(inst.Token)
            if target == nil {
                continue
            }
            if !IsAlwaysBlockingTarget(target) && (!IsAwaiterGetResultTarget(target) || awaits.Results.Contains(i)) {
                continue
            }
            let targetKey = target.FullKey()
            let allowKey = "$siteKey|$targetKey"
            if allowlist.Entries.ContainsKey(allowKey) {
                let _ = matchedAllowlistKeys.Add(allowKey)
            } else {
                violations.Add(AsyncFinding("BlockingWait: $siteKey calls $targetKey at IL_${inst.Offset:X4}", "blocking", inst.Offset))
            }
        }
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
        if target.DeclaringType == "System.Threading.Thread" && target.MethodName is "Sleep" or "Join" {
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
}
