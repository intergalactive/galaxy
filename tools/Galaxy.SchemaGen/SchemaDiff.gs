package Galaxy.Tools.SchemaGen

import System
import System.Collections.Generic
import System.Globalization
import System.Linq
import System.Text.Json

internal enum DiffMode { Api, PersistedEvent }
internal enum SchemaDirection { Request, Response, Invariant }

internal class ApiLeafEntry {
    internal let TopGroup string
    internal let JsonPath string
    internal let DottedPath string
    internal let RpcMethod string
    internal let Stability string
    internal let Schema JsonElement

    internal init(topGroup string, jsonPath string, dottedPath string, rpcMethod string, stability string, schema JsonElement) {
        TopGroup = topGroup
        JsonPath = jsonPath
        DottedPath = dottedPath
        RpcMethod = rpcMethod
        Stability = stability
        Schema = schema
    }
}

internal class ApiGroupEntry {
    internal let TopGroup string
    internal let JsonPath string
    internal let DottedPrefix string
    internal let Depth int32
    internal let ExplicitStability string
    internal let Node JsonElement
    internal let LeafMethods List[string] = List[string]()
    internal var HasStableLeaf bool = false
    internal var HasAnyLeaf bool = false

    internal init(topGroup string, jsonPath string, dottedPrefix string, depth int32, explicitStability string, node JsonElement) {
        TopGroup = topGroup
        JsonPath = jsonPath
        DottedPrefix = dottedPrefix
        Depth = depth
        ExplicitStability = explicitStability
        Node = node
    }
}

internal class EventEntry {
    internal let Tag string
    internal let JsonPath string
    internal let Branch JsonElement
    internal let DataFragments List[JsonElement]
    internal let IsEnvelopeBranch bool
    internal let AlwaysEphemeral bool
    internal let ExplicitStability string
    internal let EffectiveStability string
    internal prop Mode DiffMode -> if AlwaysEphemeral { DiffMode.Api } else { DiffMode.PersistedEvent }

    internal init(
        tag string,
        jsonPath string,
        branch JsonElement,
        dataFragments List[JsonElement],
        isEnvelopeBranch bool,
        alwaysEphemeral bool,
        explicitStability string,
        effectiveStability string
    ) {
        Tag = tag
        JsonPath = jsonPath
        Branch = branch
        DataFragments = dataFragments
        IsEnvelopeBranch = isEnvelopeBranch
        AlwaysEphemeral = alwaysEphemeral
        ExplicitStability = explicitStability
        EffectiveStability = effectiveStability
    }
}

internal class PersistedDeprecatedCandidate {
    internal let Name string
    internal let Path string
    internal let Stability string
    internal let BaseComposed ComposedSchema
    internal let CandComposed ComposedSchema

    internal init(name string, path string, stability string, baseComposed ComposedSchema, candComposed ComposedSchema) {
        Name = name
        Path = path
        Stability = stability
        BaseComposed = baseComposed
        CandComposed = candComposed
    }
}

internal class PersistedAddedField {
    internal let Name string
    internal let CandComposed ComposedSchema

    internal init(name string, candComposed ComposedSchema) {
        Name = name
        CandComposed = candComposed
    }
}

internal class SchemaDiffEngine {
    private let hasBreakOk bool
    private let asOf DateTimeOffset
    private let findings List[CompatFinding] = List[CompatFinding]()
    private let eventBranches Dictionary[JsonElement, EventEntry] = Dictionary[JsonElement, EventEntry]()
    private let standardApiGroups []string = []string{"server", "session", "clientSession", "clientGlobal"}
    private let schemaKeywords HashSet[string] = HashSet[string](StringComparer.Ordinal){
        "$$schema", "$$id", "$$ref", "$$defs", "$$comment", "$$anchor", "$$vocabulary",
        "$$recursiveRef", "$$recursiveAnchor", "title", "description", "definitions",
        "type", "properties", "patternProperties", "additionalProperties", "required",
        "allOf", "anyOf", "oneOf", "not", "if", "then", "else", "items", "prefixItems",
        "additionalItems", "unevaluatedItems", "unevaluatedProperties", "contains",
        "propertyNames", "dependentSchemas", "dependencies", "dependentRequired",
        "enum", "const", "examples", "default", "format", "pattern", "minimum", "maximum",
        "exclusiveMinimum", "exclusiveMaximum", "multipleOf", "minLength", "maxLength",
        "minItems", "maxItems", "minContains", "maxContains", "minProperties", "maxProperties",
        "readOnly", "writeOnly", "uniqueItems", "contentEncoding", "contentMediaType",
        "contentSchema", "deprecated", "deprecatedSince", "x-deprecated-since", "x-replaced-by",
        "x-stability", "x-feature", "x-secret", "x-extensible-enum", "x-type", "x-money",
        "x-protocol-version", "protocolVersion"
    }
    private let rootConstraintKeywords []string = []string{
        "$$ref", "allOf", "anyOf", "oneOf", "not", "if", "then", "else",
        "type", "enum", "const", "properties", "patternProperties", "required",
        "additionalProperties", "items", "prefixItems", "additionalItems",
        "pattern", "minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum",
        "multipleOf", "minLength", "maxLength", "minItems", "maxItems",
        "minProperties", "maxProperties", "uniqueItems", "x-extensible-enum",
        "x-type", "x-money"
    }

    internal init(hasBreakOk bool, asOf DateTimeOffset) {
        this.hasBreakOk = hasBreakOk
        this.asOf = asOf
    }

    internal func Finish() []CompatFinding {
        let dedup = HashSet[string](StringComparer.Ordinal)
        let unique = List[CompatFinding]()
        for f in findings
            .OrderBy(x -> x.File, StringComparer.Ordinal)
            .ThenBy(x -> x.Path, StringComparer.Ordinal)
            .ThenBy(x -> x.Kind, StringComparer.Ordinal)
            .ThenBy(x -> x.Message, StringComparer.Ordinal) {
            let key = "${f.File}|${f.Path}|${f.Kind}|${f.Stability}|${f.Waivable}"
            if dedup.Add(key) {
                unique.Add(f)
            }
        }
        return unique.ToArray()
    }

    private func Report(
        kind string,
        file string,
        path string,
        stability string,
        forceNonWaivable bool,
        message string
    ) {
        let normStability = if stability == "experimental" { "experimental" } else { "stable" }
        let waivable = !forceNonWaivable && kind != "stability-lowered" && normStability == "experimental"
        let waived = waivable && hasBreakOk
        findings.Add(CompatFinding(kind, file, path, normStability, waivable, waived, message))
    }

    internal func DiffRemovedRemoteDocument(file string, baseRoot JsonElement, versionBumped bool) {
        let beforeCount = findings.Count
        using let emptyDoc = JsonDocument.Parse("{}")
        DiffApiDocument(file, baseRoot, emptyDoc.RootElement, true, versionBumped)
        if findings.Count == beforeCount {
            if !(versionBumped && IsNodeDeprecationWindowSatisfied(baseRoot, baseRoot)) {
                Report("group-removed", file, "", "stable", false, "Remote schema file '$file' was removed.")
            }
        }
    }

    internal func DiffDefinitionsDocument(file string, baseRoot JsonElement, candRoot JsonElement, versionBumped bool) {
        let defStabilities = Dictionary[string, string](StringComparer.Ordinal)
        let defDirections = Dictionary[string, SchemaDirection](StringComparer.Ordinal)
        for key in []string{"definitions", "$$defs"} {
            let defs = Field(baseRoot, key)
            if defs.ValueKind == JsonValueKind.Object {
                for item in defs.EnumerateObject() {
                    let st = if Text(item.Value, "x-stability") == "experimental" { "experimental" } else { "stable" }
                    defStabilities[item.Name] = st
                    defDirections[item.Name] = SchemaDirection.Invariant
                }
            }
        }
        DiffDefinitionsMap(file, baseRoot, candRoot, defStabilities, defDirections, nil, versionBumped)
    }

    internal func DiffApiDocument(file string, baseRoot JsonElement, candRoot JsonElement, allowCustomGroups bool, versionBumped bool) {
        let baseGroups = List[ApiGroupEntry]()
        let baseLeaves = Dictionary[string, ApiLeafEntry](StringComparer.Ordinal)
        let candLeaves = Dictionary[string, ApiLeafEntry](StringComparer.Ordinal)
        let candGroupPaths = HashSet[string](StringComparer.Ordinal)

        let topGroups = CollectTopGroupNames(baseRoot, allowCustomGroups)
        for group in topGroups {
            let baseGroupNode = Field(baseRoot, group)
            if baseGroupNode.ValueKind != JsonValueKind.Object {
                continue
            }
            let topEntry = ApiGroupEntry(group, "/$group", "", 0, Text(baseGroupNode, "x-stability"), baseGroupNode)
            baseGroups.Add(topEntry)
            ExtractGroupTree(group, baseGroupNode, "/$group", "", 1, topEntry, baseGroups, baseLeaves)

            let candGroupNode = Field(candRoot, group)
            if candGroupNode.ValueKind == JsonValueKind.Object {
                let _ = candGroupPaths.Add("/$group")
                let dummyTop = ApiGroupEntry(group, "/$group", "", 0, "", candGroupNode)
                let candGroupEntries = List[ApiGroupEntry]()
                ExtractGroupTree(group, candGroupNode, "/$group", "", 1, dummyTop, candGroupEntries, candLeaves)
                for cg in candGroupEntries {
                    let _ = candGroupPaths.Add(cg.JsonPath)
                }
            }
        }

        // Determine removed top-level and namespace groups shallowest-first.
        let removedGroupPaths = List[string]()
        let coveredLeaves = HashSet[string](StringComparer.Ordinal)
        for grp in baseGroups.OrderBy(g -> g.Depth).ThenBy(g -> g.JsonPath, StringComparer.Ordinal) {
            if IsUnderAny(grp.JsonPath, removedGroupPaths) {
                continue
            }
            var survives = candGroupPaths.Contains(grp.JsonPath)
            if !survives && grp.Depth > 0 && grp.DottedPrefix != "" {
                for _, cl in candLeaves {
                    if cl.TopGroup == grp.TopGroup && cl.DottedPath.StartsWith(grp.DottedPrefix, StringComparison.Ordinal) {
                        survives = true
                        break
                    }
                }
            }
            if !survives {
                removedGroupPaths.Add(grp.JsonPath)
                let stability = if grp.HasStableLeaf {
                    "stable"
                } else if grp.HasAnyLeaf {
                    "experimental"
                } else if grp.ExplicitStability == "experimental" {
                    "experimental"
                } else if grp.Depth == 0 {
                    "stable"
                } else {
                    "experimental"
                }
                let eligibleRemoval = stability == "stable" && versionBumped &&
                    IsGroupDeprecationWindowSatisfied(grp, baseLeaves)
                if !eligibleRemoval {
                    Report("group-removed", file, grp.JsonPath, stability, false, "API group '${grp.JsonPath.TrimStart('/')}' was removed.")
                }
                for leafKey in grp.LeafMethods {
                    let _ = coveredLeaves.Add(leafKey)
                }
            }
        }

        // Check removed and surviving methods.
        for key, baseLeaf in baseLeaves {
            if coveredLeaves.Contains(key) {
                continue
            }
            if !candLeaves.TryGetValue(key, out let candLeaf) {
                if baseLeaf.Stability == "stable" && versionBumped && IsLeafDeprecationWindowSatisfied(baseLeaf.Schema) {
                    continue
                }
                let extra = if baseLeaf.Stability == "stable" && versionBumped {
                    " (protocol version bumped, but surface lacks 'deprecated: true' with >= 2-month x-deprecated-since window)"
                } else {
                    ""
                }
                Report("method-removed", file, baseLeaf.JsonPath, baseLeaf.Stability, false, "Method '${baseLeaf.RpcMethod}' was removed from '${baseLeaf.TopGroup}'$extra.")
                continue
            }
            DiffApiLeaf(file, baseRoot, baseLeaf, candRoot, candLeaf, versionBumped)
        }

        // Compute definition stabilities and directions from base leaves and diff definitions.
        let (defStabilities, defDirections) = ComputeApiDefinitionMetadata(baseRoot, baseLeaves.Values)
        DiffDefinitionsMap(file, baseRoot, candRoot, defStabilities, defDirections, nil, versionBumped)

        // If a remote schema declares ANY root-level schema constraints, diff the root itself.
        if allowCustomGroups && (HasRootSchemaConstraints(baseRoot) || HasRootSchemaConstraints(candRoot)) {
            let rootStab = if Text(baseRoot, "x-stability") == "experimental" { "experimental" } else { "stable" }
            DiffSchemaNode(
                baseRoot,
                baseRoot,
                candRoot,
                candRoot,
                file,
                "",
                rootStab,
                DiffMode.Api,
                SchemaDirection.Invariant,
                versionBumped,
                HashSet[string](StringComparer.Ordinal)
            )
        }
    }

    private func HasRootSchemaConstraints(node JsonElement) bool {
        if node.ValueKind != JsonValueKind.Object {
            return false
        }
        for key in rootConstraintKeywords {
            if node.TryGetProperty(key, out _) {
                return true
            }
        }
        return false
    }

    private func CollectTopGroupNames(root JsonElement, allowCustomGroups bool) []string {
        let names = List[string]()
        let seen = HashSet[string](StringComparer.Ordinal)
        for g in standardApiGroups {
            if root.ValueKind == JsonValueKind.Object && root.TryGetProperty(g, out let node) && node.ValueKind == JsonValueKind.Object {
                if seen.Add(g) {
                    names.Add(g)
                }
            }
        }
        if allowCustomGroups && root.ValueKind == JsonValueKind.Object {
            for entry in root.EnumerateObject() {
                if !schemaKeywords.Contains(entry.Name) && entry.Value.ValueKind == JsonValueKind.Object && seen.Add(entry.Name) {
                    names.Add(entry.Name)
                }
            }
        }
        return names.ToArray()
    }

    private func ExtractGroupTree(
        topGroup string,
        node JsonElement,
        path string,
        prefix string,
        depth int32,
        enclosing ApiGroupEntry,
        groups List[ApiGroupEntry],
        leaves Dictionary[string, ApiLeafEntry]
    ) {
        for entry in node.EnumerateObject() {
            if entry.Value.ValueKind != JsonValueKind.Object {
                continue
            }
            let name = entry.Name
            let child = entry.Value
            let childPath = "$path/$name"
            let dotted = prefix + name
            if IsApiLeaf(child) {
                let rpcMethod = Text(child, "rpcMethod")
                let method = if rpcMethod != "" {
                    rpcMethod
                } else if topGroup == "session" {
                    "session.$dotted"
                } else {
                    dotted
                }
                let rawStability = Text(child, "stability")
                let stability = if rawStability == "experimental" { "experimental" } else { "stable" }
                let leafKey = "$topGroup::$method"
                if !leaves.ContainsKey(leafKey) {
                    leaves[leafKey] = ApiLeafEntry(topGroup, childPath, dotted, method, stability, child)
                }
                enclosing.LeafMethods.Add(leafKey)
                enclosing.HasAnyLeaf = true
                if stability == "stable" {
                    enclosing.HasStableLeaf = true
                }
            } else {
                let subGroup = ApiGroupEntry(topGroup, childPath, "$dotted.", depth, Text(child, "x-stability"), child)
                groups.Add(subGroup)
                ExtractGroupTree(topGroup, child, childPath, "$dotted.", depth + 1, subGroup, groups, leaves)
                for leafKey in subGroup.LeafMethods {
                    enclosing.LeafMethods.Add(leafKey)
                }
                if subGroup.HasAnyLeaf {
                    enclosing.HasAnyLeaf = true
                }
                if subGroup.HasStableLeaf {
                    enclosing.HasStableLeaf = true
                }
            }
        }
    }

    private func IsApiLeaf(node JsonElement) bool {
        if node.ValueKind != JsonValueKind.Object || node.GetPropertyCount() == 0 {
            return false
        }
        if Text(node, "rpcMethod") != "" {
            return true
        }
        for field in node.EnumerateObject() {
            if field.Value.ValueKind != JsonValueKind.Object {
                return true
            }
        }
        return false
    }

    private func DiffApiLeaf(
        file string,
        baseRoot JsonElement,
        baseLeaf ApiLeafEntry,
        candRoot JsonElement,
        candLeaf ApiLeafEntry,
        versionBumped bool
    ) {
        if baseLeaf.Stability == "stable" && candLeaf.Stability == "experimental" {
            Report(
                "stability-lowered",
                file,
                "${candLeaf.JsonPath}/stability",
                "stable",
                true,
                "Method '${baseLeaf.RpcMethod}' stability was lowered from 'stable' to 'experimental'."
            )
        }

        let effStability = baseLeaf.Stability
        let isClientCallback = baseLeaf.TopGroup == "clientSession" || baseLeaf.TopGroup == "clientGlobal"
        let paramsDir = if isClientCallback { SchemaDirection.Response } else { SchemaDirection.Request }
        let resultDir = if isClientCallback { SchemaDirection.Request } else { SchemaDirection.Response }

        let baseHasParams = HasProperty(baseLeaf.Schema, "params")
        let candHasParams = HasProperty(candLeaf.Schema, "params")
        if !baseHasParams && candHasParams {
            let candParams = Field(candLeaf.Schema, "params")
            if SchemaRequiresAnyField(candRoot, candParams, HashSet[string](StringComparer.Ordinal)) {
                Report(
                    "params-added-required",
                    file,
                    "${candLeaf.JsonPath}/params",
                    effStability,
                    false,
                    "Method '${baseLeaf.RpcMethod}' previously took no params and now requires fields."
                )
            }
        } else if baseHasParams && !candHasParams {
            let baseParams = ComposedSchema(baseRoot, Field(baseLeaf.Schema, "params"))
            for propName, propFrags in baseParams.Fields {
                let propComposed = ComposedSchema(baseRoot, propFrags)
                let propStab = EffectiveComposedStability(propComposed, effStability)
                if propStab == "stable" && versionBumped && IsComposedDeprecationWindowSatisfied(propComposed) {
                    continue
                }
                Report(
                    "field-removed",
                    file,
                    "${baseLeaf.JsonPath}/params/properties/$propName",
                    propStab,
                    false,
                    "Method '${baseLeaf.RpcMethod}' removed params containing field '$propName'."
                )
            }
        } else if baseHasParams && candHasParams {
            DiffSchemaNode(
                baseRoot,
                Field(baseLeaf.Schema, "params"),
                candRoot,
                Field(candLeaf.Schema, "params"),
                file,
                "${candLeaf.JsonPath}/params",
                effStability,
                DiffMode.Api,
                paramsDir,
                versionBumped,
                HashSet[string](StringComparer.Ordinal)
            )
        }

        let baseHasResult = HasProperty(baseLeaf.Schema, "result")
        let candHasResult = HasProperty(candLeaf.Schema, "result")
        if baseHasResult && !candHasResult {
            if !(effStability == "stable" && versionBumped && IsNodeDeprecationWindowSatisfied(baseRoot, Field(baseLeaf.Schema, "result"))) {
                Report(
                    "result-removed",
                    file,
                    "${baseLeaf.JsonPath}/result",
                    effStability,
                    false,
                    "Method '${baseLeaf.RpcMethod}' removed its result schema."
                )
            }
        } else if baseHasResult && candHasResult {
            DiffSchemaNode(
                baseRoot,
                Field(baseLeaf.Schema, "result"),
                candRoot,
                Field(candLeaf.Schema, "result"),
                file,
                "${candLeaf.JsonPath}/result",
                effStability,
                DiffMode.Api,
                resultDir,
                versionBumped,
                HashSet[string](StringComparer.Ordinal)
            )
        }
    }

    private func SchemaRequiresAnyField(root JsonElement, schema JsonElement, visited HashSet[string]) bool {
        let ptr = Text(schema, "$$ref")
        if ptr != "" && !visited.Add(ptr) {
            return false
        }
        let composed = ComposedSchema(root, schema)
        if composed.BoolValue == false {
            return true
        }
        if composed.Required.Count > 0 {
            return true
        }
        if let minP = composed.MinProperties {
            if minP > 0 {
                return true
            }
        }
        for unionEntry in composed.Unions {
            let branches = unionEntry.Item2
            if branches.Count > 0 {
                var allRequire = true
                for b in branches {
                    if !SchemaRequiresAnyField(root, b, HashSet[string](visited, StringComparer.Ordinal)) {
                        allRequire = false
                        break
                    }
                }
                if allRequire {
                    return true
                }
            }
        }
        return false
    }

    private func ComputeApiDefinitionMetadata(
        baseRoot JsonElement,
        leaves IEnumerable[ApiLeafEntry]
    ) (Dictionary[string, string], Dictionary[string, SchemaDirection]) {
        let stableRefs = HashSet[string](StringComparer.Ordinal)
        let expRefs = HashSet[string](StringComparer.Ordinal)
        let reqRefs = HashSet[string](StringComparer.Ordinal)
        let respRefs = HashSet[string](StringComparer.Ordinal)
        for leaf in leaves {
            let isCallback = leaf.TopGroup == "clientSession" || leaf.TopGroup == "clientGlobal"
            if HasProperty(leaf.Schema, "params") {
                let dirSet = if isCallback { respRefs } else { reqRefs }
                CollectReachableDefinitions(baseRoot, Field(leaf.Schema, "params"), leaf.Stability, stableRefs, expRefs, dirSet, HashSet[string](StringComparer.Ordinal))
            }
            if HasProperty(leaf.Schema, "result") {
                let dirSet = if isCallback { reqRefs } else { respRefs }
                CollectReachableDefinitions(baseRoot, Field(leaf.Schema, "result"), leaf.Stability, stableRefs, expRefs, dirSet, HashSet[string](StringComparer.Ordinal))
            }
        }
        let stabilities = Dictionary[string, string](StringComparer.Ordinal)
        let directions = Dictionary[string, SchemaDirection](StringComparer.Ordinal)
        for key in []string{"definitions", "$$defs"} {
            let defs = Field(baseRoot, key)
            if defs.ValueKind != JsonValueKind.Object {
                continue
            }
            for item in defs.EnumerateObject() {
                let explicit = Text(item.Value, "x-stability")
                let stability = if explicit == "experimental" {
                    "experimental"
                } else if explicit == "stable" {
                    "stable"
                } else if stableRefs.Contains(item.Name) {
                    "stable"
                } else if expRefs.Contains(item.Name) {
                    "experimental"
                } else {
                    "stable"
                }
                stabilities[item.Name] = stability
                let inReq = reqRefs.Contains(item.Name)
                let inResp = respRefs.Contains(item.Name)
                directions[item.Name] = if inReq && !inResp {
                    SchemaDirection.Request
                } else if inResp && !inReq {
                    SchemaDirection.Response
                } else {
                    SchemaDirection.Invariant
                }
            }
        }
        return (stabilities, directions)
    }

    private func CollectReachableDefinitions(
        root JsonElement,
        node JsonElement,
        inheritedStability string,
        stableRefs HashSet[string],
        expRefs HashSet[string],
        dirRefs HashSet[string],
        visited HashSet[string]
    ) {
        if node.ValueKind != JsonValueKind.Object {
            return
        }
        let eff = EffectiveNodeStability(node, inheritedStability)
        let pointer = Text(node, "$$ref")
        if pointer != "" {
            if let defName = LocalDefinitionName(pointer) {
                let _ = if eff == "stable" { stableRefs.Add(defName) } else { expRefs.Add(defName) }
                let _ = dirRefs.Add(defName)
            }
            let visitKey = "$eff::$pointer"
            if visited.Add(visitKey) {
                if let target = ApiShape.Resolve(root, pointer) {
                    CollectReachableDefinitions(root, target, eff, stableRefs, expRefs, dirRefs, visited)
                }
            }
        }
        for key in []string{"properties", "patternProperties", "dependentSchemas"} {
            let section = Field(node, key)
            if section.ValueKind == JsonValueKind.Object {
                for item in section.EnumerateObject() {
                    CollectReachableDefinitions(root, item.Value, eff, stableRefs, expRefs, dirRefs, visited)
                }
            }
        }
        for key in []string{"allOf", "anyOf", "oneOf", "prefixItems"} {
            let arr = Field(node, key)
            if arr.ValueKind == JsonValueKind.Array {
                for item in arr.EnumerateArray() {
                    CollectReachableDefinitions(root, item, eff, stableRefs, expRefs, dirRefs, visited)
                }
            }
        }
        let items = Field(node, "items")
        if items.ValueKind == JsonValueKind.Array {
            for item in items.EnumerateArray() {
                CollectReachableDefinitions(root, item, eff, stableRefs, expRefs, dirRefs, visited)
            }
        } else if items.ValueKind == JsonValueKind.Object {
            CollectReachableDefinitions(root, items, eff, stableRefs, expRefs, dirRefs, visited)
        }
        for key in []string{"additionalProperties", "additionalItems"} {
            let extra = Field(node, key)
            if extra.ValueKind == JsonValueKind.Object {
                CollectReachableDefinitions(root, extra, eff, stableRefs, expRefs, dirRefs, visited)
            }
        }
    }

    private func CollectAllReferencedDefinitions(
        root JsonElement,
        node JsonElement,
        found HashSet[string],
        visited HashSet[string]
    ) {
        if node.ValueKind != JsonValueKind.Object {
            return
        }
        if eventBranches.TryGetValue(node, out let branch) && branch.AlwaysEphemeral {
            return
        }
        let pointer = Text(node, "$$ref")
        if pointer != "" {
            if let defName = LocalDefinitionName(pointer) {
                let _ = found.Add(defName)
            }
            if visited.Add(pointer) {
                if let target = ApiShape.Resolve(root, pointer) {
                    CollectAllReferencedDefinitions(root, target, found, visited)
                }
            }
        }
        for key in []string{"properties", "patternProperties", "dependentSchemas"} {
            let section = Field(node, key)
            if section.ValueKind == JsonValueKind.Object {
                for item in section.EnumerateObject() {
                    CollectAllReferencedDefinitions(root, item.Value, found, visited)
                }
            }
        }
        for key in []string{"allOf", "anyOf", "oneOf", "prefixItems"} {
            let arr = Field(node, key)
            if arr.ValueKind == JsonValueKind.Array {
                for item in arr.EnumerateArray() {
                    CollectAllReferencedDefinitions(root, item, found, visited)
                }
            }
        }
        let items = Field(node, "items")
        if items.ValueKind == JsonValueKind.Array {
            for item in items.EnumerateArray() {
                CollectAllReferencedDefinitions(root, item, found, visited)
            }
        } else if items.ValueKind == JsonValueKind.Object {
            CollectAllReferencedDefinitions(root, items, found, visited)
        }
        for key in []string{"additionalProperties", "additionalItems"} {
            let extra = Field(node, key)
            if extra.ValueKind == JsonValueKind.Object {
                CollectAllReferencedDefinitions(root, extra, found, visited)
            }
        }
    }

    private func DiffDefinitionsMap(
        file string,
        baseRoot JsonElement,
        candRoot JsonElement,
        defStabilities Dictionary[string, string],
        defDirections Dictionary[string, SchemaDirection],
        persistedDefs HashSet[string]?,
        versionBumped bool
    ) {
        for key in []string{"definitions", "$$defs"} {
            let baseDefs = Field(baseRoot, key)
            if baseDefs.ValueKind != JsonValueKind.Object {
                continue
            }
            let candDefs = Field(candRoot, key)
            let altKey = if key == "definitions" { "$$defs" } else { "definitions" }
            let candAltDefs = Field(candRoot, altKey)
            for item in baseDefs.EnumerateObject() {
                let defName = item.Name
                let stability = defStabilities.GetValueOrDefault(defName, "stable")
                let direction = defDirections.GetValueOrDefault(defName, SchemaDirection.Invariant)
                let isPersisted = persistedDefs != nil && persistedDefs.Contains(defName)
                var candDef = default(JsonElement)
                var found = false
                if candDefs.ValueKind == JsonValueKind.Object && candDefs.TryGetProperty(defName, out candDef) {
                    found = true
                } else if candAltDefs.ValueKind == JsonValueKind.Object && candAltDefs.TryGetProperty(defName, out candDef) {
                    found = true
                }
                if !found {
                    if !isPersisted && stability == "stable" && versionBumped && IsNodeDeprecationWindowSatisfied(baseRoot, item.Value) {
                        continue
                    }
                    Report("definition-removed", file, "/$key/$defName", stability, isPersisted, "Definition '$defName' was removed.")
                    continue
                }
                let mode = if isPersisted { DiffMode.PersistedEvent } else { DiffMode.Api }
                let active = HashSet[string](StringComparer.Ordinal)
                let defPtr = "#/$key/$defName"
                let _ = active.Add("$defPtr|$defPtr|$mode|$direction")
                DiffSchemaNode(baseRoot, item.Value, candRoot, candDef, file, "/$key/$defName", stability, mode, direction, versionBumped, active)
            }
        }
    }

    internal func DiffSessionEvents(file string, baseRoot JsonElement, candRoot JsonElement) {
        let baseEvents = ExtractSessionEvents(baseRoot)
        let candEvents = ExtractSessionEvents(candRoot)
        // A named event union is also visited by the generic definition walker.
        // Its branches retain their own durability and stability on that pass.
        for _, ev in baseEvents {
            if ev.IsEnvelopeBranch { eventBranches.Add(ev.Branch, ev) }
        }

        // Identify ALL definitions reachable from the complete persisted envelope AND every persistable event.
        let persistedDefs = HashSet[string](StringComparer.Ordinal)
        let _ = persistedDefs.Add("SessionEventEnvelope")
        for key in []string{"definitions", "$$defs"} {
            let defs = Field(baseRoot, key)
            if defs.ValueKind == JsonValueKind.Object && defs.TryGetProperty("SessionEventEnvelope", out let envNode) {
                CollectAllReferencedDefinitions(baseRoot, envNode, persistedDefs, HashSet[string](StringComparer.Ordinal))
            }
        }

        let stableDefs = HashSet[string](StringComparer.Ordinal)
        let expDefs = HashSet[string](StringComparer.Ordinal)
        let dummyDirs = HashSet[string](StringComparer.Ordinal)
        for _, ev in baseEvents {
            if !ev.AlwaysEphemeral {
                CollectAllReferencedDefinitions(baseRoot, ev.Branch, persistedDefs, HashSet[string](StringComparer.Ordinal))
                for frag in ev.DataFragments {
                    CollectAllReferencedDefinitions(baseRoot, frag, persistedDefs, HashSet[string](StringComparer.Ordinal))
                }
            }
            CollectReachableDefinitions(baseRoot, ev.Branch, ev.EffectiveStability, stableDefs, expDefs, dummyDirs, HashSet[string](StringComparer.Ordinal))
            for frag in ev.DataFragments {
                CollectReachableDefinitions(baseRoot, frag, ev.EffectiveStability, stableDefs, expDefs, dummyDirs, HashSet[string](StringComparer.Ordinal))
            }
        }

        let defStabilities = Dictionary[string, string](StringComparer.Ordinal)
        let defDirections = Dictionary[string, SchemaDirection](StringComparer.Ordinal)
        for key in []string{"definitions", "$$defs"} {
            let defs = Field(baseRoot, key)
            if defs.ValueKind != JsonValueKind.Object {
                continue
            }
            for item in defs.EnumerateObject() {
                let composed = ComposedSchema(baseRoot, item.Value)
                let explicit = composed.ExplicitStability
                let stab = if explicit == "experimental" {
                    "experimental"
                } else if explicit == "stable" {
                    "stable"
                } else if stableDefs.Contains(item.Name) {
                    "stable"
                } else if expDefs.Contains(item.Name) {
                    "experimental"
                } else {
                    "stable"
                }
                defStabilities[item.Name] = stab
                defDirections[item.Name] = SchemaDirection.Invariant
            }
        }

        DiffDefinitionsMap(file, baseRoot, candRoot, defStabilities, defDirections, persistedDefs, false)

        for tag, baseEv in baseEvents {
            if !candEvents.TryGetValue(tag, out let candEv) {
                Report(
                    "event-type-removed",
                    file,
                    baseEv.JsonPath,
                    baseEv.EffectiveStability,
                    true,
                    "Session event type '$tag' was removed."
                )
                continue
            }

            if baseEv.ExplicitStability == "stable" && candEv.ExplicitStability == "experimental" {
                Report(
                    "stability-lowered",
                    file,
                    "${candEv.JsonPath}/stability",
                    "stable",
                    true,
                    "Session event type '$tag' stability was lowered from 'stable' to 'experimental'."
                )
            }

            if baseEv.AlwaysEphemeral && !candEv.AlwaysEphemeral {
                Report(
                    "event-made-persisted",
                    file,
                    candEv.JsonPath,
                    baseEv.EffectiveStability,
                    true,
                    "Always-ephemeral session event type '$tag' was made persistable."
                )
            } else if !baseEv.AlwaysEphemeral && candEv.AlwaysEphemeral {
                Report(
                    "field-made-required",
                    file,
                    "${candEv.JsonPath}/properties/ephemeral",
                    baseEv.EffectiveStability,
                    true,
                    "Persistable session event type '$tag' was changed to require ephemeral: true."
                )
            }

            // If both branches are pure local $ref to the exact same surviving event branch definition,
            // DiffDefinitionsMap already checked its full body (including data) in PersistedEvent/Api mode.
            let baseBranchComposed = ComposedSchema(baseRoot, baseEv.Branch)
            let candBranchComposed = ComposedSchema(candRoot, candEv.Branch)
            if baseEv.IsEnvelopeBranch && candEv.IsEnvelopeBranch &&
               baseBranchComposed.IsPureLocalDefRef && candBranchComposed.IsPureLocalDefRef &&
               baseBranchComposed.DirectRef == candBranchComposed.DirectRef &&
               ApiShape.Resolve(candRoot, candBranchComposed.DirectRef) != nil {
                continue
            }

            if baseEv.DataFragments.Count > 0 && candEv.DataFragments.Count > 0 {
                let dataPath = if baseEv.IsEnvelopeBranch { "${candEv.JsonPath}/properties/data" } else { candEv.JsonPath }
                DiffComposedNodes(
                    baseRoot,
                    ComposedSchema(baseRoot, baseEv.DataFragments),
                    candRoot,
                    ComposedSchema(candRoot, candEv.DataFragments),
                    file,
                    dataPath,
                    baseEv.EffectiveStability,
                    baseEv.Mode,
                    SchemaDirection.Invariant,
                    false,
                    HashSet[string](StringComparer.Ordinal)
                )
            }
        }
    }

    private func ExtractSessionEvents(root JsonElement) SortedDictionary[string, EventEntry] {
        let result = SortedDictionary[string, EventEntry](StringComparer.Ordinal)

        // In Galaxy.SchemaGen (UnionEmitter), entries under "events" map are directly payload schemas,
        // NOT envelope schemas; never inspect payload fields named "data" or "ephemeral" as envelope markers.
        let eventsMap = Field(root, "events")
        if eventsMap.ValueKind == JsonValueKind.Object {
            for item in eventsMap.EnumerateObject() {
                let tag = item.Name
                let payloadNode = item.Value
                let composed = ComposedSchema(root, payloadNode)
                let explicitStab = composed.ExplicitStability
                let effStab = EventStability(root, payloadNode, explicitStab)
                result[tag] = EventEntry(
                    tag,
                    "/events/$tag",
                    payloadNode,
                    List[JsonElement]{payloadNode},
                    false,
                    false,
                    explicitStab,
                    effStab
                )
            }
        }

        // Entries under oneOf (root, definitions.SessionEvent, definitions.SessionEventEnvelope)
        // ARE envelope branches whose effective envelope shape governs type, data, stability, and ephemeral.
        let definitions = if Field(root, "definitions").ValueKind == JsonValueKind.Object { Field(root, "definitions") } else { Field(root, "$$defs") }
        let candidates = []Tuple[JsonElement, string]{
            Tuple.Create(root, ""),
            Tuple.Create(Field(definitions, "SessionEvent"), "/definitions/SessionEvent"),
            Tuple.Create(Field(definitions, "SessionEventEnvelope"), "/definitions/SessionEventEnvelope")
        }
        for pair in candidates {
            let container = pair.Item1
            let basePath = pair.Item2
            let alternatives = Field(container, "oneOf")
            if alternatives.ValueKind != JsonValueKind.Array {
                continue
            }
            var idx = 0
            for branch in alternatives.EnumerateArray() {
                let composedBranch = ComposedSchema(root, branch)
                let tag = ExtractEnvelopeStringConst(root, composedBranch, "type")
                if tag != "" && !result.ContainsKey(tag) {
                    let dataFrags = if composedBranch.Fields.TryGetValue("data", out let list) {
                        list
                    } else {
                        List[JsonElement]()
                    }
                    let explicitStab = composedBranch.ExplicitStability
                    let effStab = EventStability(root, branch, explicitStab)
                    let alwaysEph = IsAlwaysEphemeralEnvelope(root, composedBranch)
                    result[tag] = EventEntry(
                        tag,
                        "$basePath/oneOf/$idx",
                        branch,
                        dataFrags,
                        true,
                        alwaysEph,
                        explicitStab,
                        effStab
                    )
                }
                idx++
            }
        }
        return result
    }

    private func EventStability(root JsonElement, node JsonElement, explicit string) string {
        return if explicit == "experimental" || EventMarkers(root, node).Internal { "experimental" } else { "stable" }
    }

    private func ExtractEnvelopeStringConst(root JsonElement, envelope ComposedSchema, propName string) string {
        if !envelope.Fields.TryGetValue(propName, out let frags) || frags.Count == 0 {
            return ""
        }
        let fieldComposed = ComposedSchema(root, frags)
        if let closed = fieldComposed.ClosedEnum {
            if closed.Count == 1 {
                for token in closed {
                    if token.Length >= 2 && token[0] == '"' && token[token.Length - 1] == '"' {
                        using let doc = JsonDocument.Parse(token)
                        return doc.RootElement.GetString() ?? ""
                    }
                }
            }
        }
        return ""
    }

    // Event persistence is governed strictly by the envelope's effective required ephemeral: const true.
    private func IsAlwaysEphemeralEnvelope(root JsonElement, envelope ComposedSchema) bool {
        if !envelope.Required.Contains("ephemeral") {
            return false
        }
        if !envelope.Fields.TryGetValue("ephemeral", out let ephFrags) || ephFrags.Count == 0 {
            return false
        }
        let ephComposed = ComposedSchema(root, ephFrags)
        if let closed = ephComposed.ClosedEnum {
            return closed.Count == 1 && closed.Contains("true")
        }
        return false
    }

    private func DiffSchemaNode(
        baseRoot JsonElement,
        baseNode JsonElement,
        candRoot JsonElement,
        candNode JsonElement,
        file string,
        path string,
        inheritedStability string,
        mode DiffMode,
        direction SchemaDirection,
        versionBumped bool,
        activePairs HashSet[string]
    ) {
        let baseComposed = ComposedSchema(baseRoot, baseNode)
        let candComposed = ComposedSchema(candRoot, candNode)
        DiffComposedNodes(baseRoot, baseComposed, candRoot, candComposed, file, path, inheritedStability, mode, direction, versionBumped, activePairs)
    }

    private func DiffComposedNodes(
        baseRoot JsonElement,
        baseComposed ComposedSchema,
        candRoot JsonElement,
        candComposed ComposedSchema,
        file string,
        path string,
        inheritedStability string,
        mode DiffMode,
        direction SchemaDirection,
        versionBumped bool,
        activePairs HashSet[string]
    ) {
        let effStability = EffectiveComposedStability(baseComposed, inheritedStability)
        if effStability == "stable" && candComposed.ExplicitXStability == "experimental" {
            Report(
                "stability-lowered",
                file,
                "$path/x-stability",
                "stable",
                true,
                "Surface at '$path' lowered x-stability from 'stable' to 'experimental'."
            )
        }

        // Pure identical local definition ref with NO structural sibling/allOf constraints:
        // already diffed once under definitions/.
        if baseComposed.IsPureLocalDefRef && candComposed.IsPureLocalDefRef &&
           baseComposed.DirectRef == candComposed.DirectRef &&
           ApiShape.Resolve(candRoot, candComposed.DirectRef) != nil {
            return
        }

        // Path-independent backtracking cycle guard for recursive $ref comparisons (even when ref names differ!).
        var pairKey = ""
        if baseComposed.DirectRef != "" && candComposed.DirectRef != "" {
            pairKey = "${baseComposed.DirectRef}|${candComposed.DirectRef}|$mode|$direction"
            if !activePairs.Add(pairKey) {
                return
            }
        }

        try {
            DiffComposedBody(baseRoot, baseComposed, candRoot, candComposed, file, path, effStability, mode, direction, versionBumped, activePairs)
        } finally {
            if pairKey != "" {
                let _ = activePairs.Remove(pairKey)
            }
        }
    }

    private func DiffComposedBody(
        baseRoot JsonElement,
        baseComposed ComposedSchema,
        candRoot JsonElement,
        candComposed ComposedSchema,
        file string,
        path string,
        effStability string,
        mode DiffMode,
        direction SchemaDirection,
        versionBumped bool,
        activePairs HashSet[string]
    ) {
        let forceNonWaivable = mode == DiffMode.PersistedEvent

        // 1. Boolean schemas.
        if baseComposed.BoolValue != nil || candComposed.BoolValue != nil {
            if let bb = baseComposed.BoolValue, let cb = candComposed.BoolValue {
                if bb && !cb {
                    Report("type-changed", file, path, effStability, forceNonWaivable, "Schema tightened from true to false.")
                } else if !bb && cb && mode == DiffMode.PersistedEvent {
                    Report("persisted-field-widened", file, path, effStability, true, "Persisted schema widened from false to true.")
                }
                return
            }
            if baseComposed.BoolValue == false {
                if mode == DiffMode.PersistedEvent {
                    Report("persisted-field-widened", file, path, effStability, true, "Persisted schema widened from false.")
                }
                return
            }
            if candComposed.BoolValue == false {
                Report("type-changed", file, path, effStability, forceNonWaivable, "Schema tightened to false.")
                return
            }
        }

        // 2. Wire type annotations x-type / x-money.
        if (baseComposed.XType != "" || candComposed.XType != "") && baseComposed.XType != candComposed.XType {
            let kind = if mode == DiffMode.PersistedEvent { "persisted-field-widened" } else { "type-changed" }
            Report(kind, file, path, effStability, forceNonWaivable, "Wire type annotation x-type changed from '${baseComposed.XType}' to '${candComposed.XType}'.")
            return
        }
        if baseComposed.XMoney != candComposed.XMoney {
            let kind = if mode == DiffMode.PersistedEvent { "persisted-field-widened" } else { "type-changed" }
            Report(kind, file, path, effStability, forceNonWaivable, "Money annotation x-money changed.")
            return
        }

        // 3. Nullability.
        if baseComposed.IsNullable != candComposed.IsNullable {
            if !baseComposed.IsNullable && candComposed.IsNullable && mode == DiffMode.PersistedEvent {
                Report("persisted-field-widened", file, path, effStability, true, "Persisted field was widened to accept null.")
            } else {
                Report("type-changed", file, path, effStability, forceNonWaivable, "Nullability changed (base nullable=${baseComposed.IsNullable}, candidate nullable=${candComposed.IsNullable}).")
            }
            return
        }

        // 4. Effective JSON Schema type set.
        let baseHasUnion = baseComposed.Unions.Count > 0
        let candHasUnion = candComposed.Unions.Count > 0
        if !SetEquals(baseComposed.Types, candComposed.Types) {
            if !(baseHasUnion && candHasUnion && !baseComposed.HasExplicitType && !candComposed.HasExplicitType) {
                if mode == DiffMode.PersistedEvent && IsPersistedTypeWidened(baseComposed.Types, candComposed.Types) {
                    Report(
                        "persisted-field-widened",
                        file,
                        path,
                        effStability,
                        true,
                        "Persisted field type widened from ${FormatTypeSet(baseComposed.Types)} to ${FormatTypeSet(candComposed.Types)}."
                    )
                } else {
                    Report(
                        "type-changed",
                        file,
                        path,
                        effStability,
                        forceNonWaivable,
                        "Field type changed from ${FormatTypeSet(baseComposed.Types)} to ${FormatTypeSet(candComposed.Types)}."
                    )
                }
                return
            }
        }

        // 5. Unions (oneOf / anyOf) — NEVER skip sibling constraints after comparing unions!
        if baseHasUnion || candHasUnion {
            DiffComposedUnions(
                baseRoot, baseComposed,
                candRoot, candComposed,
                file, path, effStability, mode, direction, versionBumped, activePairs
            )
        }

        // 6. Closed enum / const / x-extensible-enum.
        let isRemoteVersionBumpField = file == "remote.schema.json" && versionBumped &&
            (path == "/server/remote.hello/result/properties/protocolVersion" ||
             path == "/server/remote/hello/result/properties/protocolVersion")
        if !isRemoteVersionBumpField {
            DiffComposedEnums(baseComposed, candComposed, file, path, effStability, mode)
        }

        // 7. Regex patterns (distinguishing tightening vs demonstrable relaxation).
        DiffComposedPatterns(baseComposed, candComposed, file, path, effStability, mode, direction)

        // 8. Scalar & collection bounds (especially persisted-event relaxation detection).
        if mode == DiffMode.PersistedEvent {
            DiffPersistedBounds(baseComposed, candComposed, file, path, effStability)
        }

        // 9. Object shape (properties, required, additionalProperties) — including siblings beside unions!
        if baseComposed.IsObjectLike || candComposed.IsObjectLike {
            DiffComposedObject(baseRoot, baseComposed, candRoot, candComposed, file, path, effStability, mode, direction, versionBumped, activePairs)
        }

        // 10. Array / tuple shape (items, prefixItems, additionalItems, minItems).
        if baseComposed.IsArrayLike || candComposed.IsArrayLike {
            DiffComposedArray(baseRoot, baseComposed, candRoot, candComposed, file, path, effStability, mode, direction, versionBumped, activePairs)
        }
    }

    private func DiffComposedUnions(
        baseRoot JsonElement,
        baseComposed ComposedSchema,
        candRoot JsonElement,
        candComposed ComposedSchema,
        file string,
        path string,
        effStability string,
        mode DiffMode,
        direction SchemaDirection,
        versionBumped bool,
        activePairs HashSet[string]
    ) {
        let forceNonWaivable = mode == DiffMode.PersistedEvent
        if baseComposed.Unions.Count > 0 && candComposed.Unions.Count > 0 {
            let baseUnion = baseComposed.Unions[0]
            let candUnion = candComposed.Unions[0]
            let baseKey = baseUnion.Item1
            let bb = baseUnion.Item2
            let candKey = candUnion.Item1
            let cb = candUnion.Item2

            // Check union operator changes: anyOf -> oneOf is breaking when branches can overlap;
            // oneOf -> anyOf in persisted mode widens when branches can overlap.
            if baseKey == "anyOf" && candKey == "oneOf" && HasOverlappingBranches(candRoot, cb) {
                Report(
                    "union-narrowed",
                    file,
                    "$path/$candKey",
                    effStability,
                    forceNonWaivable,
                    "Union operator tightened from 'anyOf' to 'oneOf' with potentially overlapping branches."
                )
            } else if baseKey == "oneOf" && candKey == "anyOf" && mode == DiffMode.PersistedEvent && HasOverlappingBranches(candRoot, cb) {
                Report(
                    "persisted-field-widened",
                    file,
                    "$path/$candKey",
                    effStability,
                    true,
                    "Persisted union widened from 'oneOf' to 'anyOf' with potentially overlapping branches."
                )
            }

            // Discriminated union by 'kind' or 'type'.
            let discProp = DetectDiscriminatorProperty(baseRoot, bb)
            if discProp != "" {
                let baseMap = Dictionary[string, JsonElement](StringComparer.Ordinal)
                for branch in bb {
                    let tag = ExtractBranchDiscriminator(baseRoot, branch, discProp)
                    if tag != "" {
                        baseMap[tag] = branch
                    }
                }
                let candMap = Dictionary[string, JsonElement](StringComparer.Ordinal)
                for branch in cb {
                    let tag = ExtractBranchDiscriminator(candRoot, branch, discProp)
                    if tag != "" {
                        candMap[tag] = branch
                    }
                }
                for tag, bBranch in baseMap {
                    if !candMap.TryGetValue(tag, out let cBranch) {
                        let bComposed = ComposedSchema(baseRoot, bBranch)
                        let branchStab = EffectiveComposedStability(bComposed, effStability)
                        if mode == DiffMode.Api && branchStab == "stable" && versionBumped && IsComposedDeprecationWindowSatisfied(bComposed) {
                            continue
                        }
                        Report(
                            "union-narrowed",
                            file,
                            "$path/$baseKey/$tag",
                            branchStab,
                            forceNonWaivable,
                            "Discriminated union member '$discProp=$tag' was removed."
                        )
                    } else if eventBranches.TryGetValue(bBranch, out let ev) {
                        DiffSchemaNode(baseRoot, bBranch, candRoot, cBranch, file, "$path/$candKey/$tag", ev.EffectiveStability, ev.Mode, direction, versionBumped, activePairs)
                    } else {
                        DiffSchemaNode(baseRoot, bBranch, candRoot, cBranch, file, "$path/$candKey/$tag", effStability, mode, direction, versionBumped, activePairs)
                    }
                }
                return
            }

            // Non-discriminated union: Phase 1 exact structural fingerprint matching first (prevents reordering false positives!).
            let matchedBase = HashSet[int32]()
            let matchedCand = HashSet[int32]()
            let baseFingerprints = List[string]()
            for b in bb {
                baseFingerprints.Add(CanonicalJson.SchemaFingerprint(baseRoot, b))
            }
            let candFingerprints = List[string]()
            for c in cb {
                candFingerprints.Add(CanonicalJson.SchemaFingerprint(candRoot, c))
            }
            for i in 0 ... bb.Count {
                for j in 0 ... cb.Count {
                    if matchedCand.Contains(j) {
                        continue
                    }
                    if baseFingerprints[i] == candFingerprints[j] {
                        let _ = matchedBase.Add(i)
                        let _ = matchedCand.Add(j)
                        break
                    }
                }
            }

            // Phase 2 best-similarity matching for remaining modified branches.
            for i in 0 ... bb.Count {
                if matchedBase.Contains(i) {
                    continue
                }
                let bBranch = bb[i]
                let matchIdx = FindBestMatchingBranch(baseRoot, bBranch, candRoot, cb, matchedCand)
                if matchIdx < 0 {
                    let bComposed = ComposedSchema(baseRoot, bBranch)
                    let branchStab = EffectiveComposedStability(bComposed, effStability)
                    if mode == DiffMode.Api && branchStab == "stable" && versionBumped && IsComposedDeprecationWindowSatisfied(bComposed) {
                        continue
                    }
                    Report(
                        "union-narrowed",
                        file,
                        "$path/$baseKey/$i",
                        branchStab,
                        forceNonWaivable,
                        "Union branch #$i (${BranchSignature(baseRoot, bBranch)}) was removed."
                    )
                } else {
                    let _ = matchedCand.Add(matchIdx)
                    DiffSchemaNode(baseRoot, bBranch, candRoot, cb[matchIdx], file, "$path/$candKey/$matchIdx", effStability, mode, direction, versionBumped, activePairs)
                }
            }

            if mode == DiffMode.PersistedEvent && matchedCand.Count < cb.Count {
                Report(
                    "persisted-field-widened",
                    file,
                    "$path/$candKey",
                    effStability,
                    true,
                    "Persisted field union added ${cb.Count - matchedCand.Count} new non-discriminated branch(es)."
                )
            }
            return
        }

        if baseComposed.Unions.Count > 0 {
            let baseUnion = baseComposed.Unions[0]
            let baseKey = baseUnion.Item1
            let bb = baseUnion.Item2
            if bb.Count > 1 {
                Report("union-narrowed", file, "$path/$baseKey", effStability, forceNonWaivable, "Union was narrowed to a single schema.")
            } else {
                Report("type-changed", file, path, effStability, forceNonWaivable, "Union was replaced by an incompatible schema.")
            }
            return
        }

        if candComposed.Unions.Count > 0 {
            let candKey = candComposed.Unions[0].Item1
            if baseComposed.Types.Count == 0 && !baseComposed.IsObjectLike && !baseComposed.IsArrayLike {
                Report("type-changed", file, path, effStability, forceNonWaivable, "Unconstrained schema was restricted to a union.")
            } else if mode == DiffMode.PersistedEvent {
                Report("persisted-field-widened", file, "$path/$candKey", effStability, true, "Persisted field was widened to a union.")
            } else {
                Report("type-changed", file, path, effStability, false, "Schema type changed to a union.")
            }
        }
    }

    private func HasOverlappingBranches(root JsonElement, branches List[JsonElement]) bool {
        for i in 0 ... branches.Count {
            for j in i + 1 ... branches.Count {
                if CanBranchesOverlap(root, branches[i], branches[j]) {
                    return true
                }
            }
        }
        return false
    }

    private func CanBranchesOverlap(root JsonElement, a JsonElement, b JsonElement) bool {
        let ca = ComposedSchema(root, a)
        let cb = ComposedSchema(root, b)
        // Disjoint discriminator literal values on kind/type?
        for propName in []string{"kind", "type"} {
            let da = ExtractEnvelopeStringConst(root, ca, propName)
            let db = ExtractEnvelopeStringConst(root, cb, propName)
            if da != "" && db != "" && da != db {
                return false
            }
        }
        // Disjoint closed enum / const sets?
        if let ea = ca.ClosedEnum, let eb = cb.ClosedEnum {
            var anyShared = false
            for token in ea {
                if eb.Contains(token) {
                    anyShared = true
                    break
                }
            }
            if !anyShared {
                return false
            }
        }
        // Disjoint effective JSON Schema types (note: integer and number OVERLAP!)?
        if ca.Types.Count > 0 && cb.Types.Count > 0 {
            var anyOverlap = false
            for ta in ca.Types {
                for tb in cb.Types {
                    if TypesCanOverlap(ta, tb) {
                        anyOverlap = true
                        break
                    }
                }
                if anyOverlap { break }
            }
            if !anyOverlap && !(ca.IsNullable && cb.IsNullable) {
                return false
            }
        }
        return true
    }

    private func TypesCanOverlap(a string, b string) bool {
        if a == b {
            return true
        }
        return (a == "integer" && b == "number") || (a == "number" && b == "integer")
    }

    private func DiffComposedEnums(
        baseComposed ComposedSchema,
        candComposed ComposedSchema,
        file string,
        path string,
        effStability string,
        mode DiffMode
    ) {
        let forceNonWaivable = mode == DiffMode.PersistedEvent
        let baseClosed = baseComposed.ClosedEnum
        let candClosed = candComposed.ClosedEnum
        let baseExt = baseComposed.ExtensibleEnum
        let candExt = candComposed.ExtensibleEnum

        if baseClosed == nil && candClosed != nil {
            Report("enum-narrowed", file, "$path/enum", effStability, forceNonWaivable, "Open schema was narrowed to a closed enum/const.")
        } else if let bc = baseClosed, let cc = candClosed {
            let removed = bc.Where(v -> !cc.Contains(v)).OrderBy(v -> v, StringComparer.Ordinal).ToArray()
            if removed.Length > 0 {
                Report(
                    "enum-narrowed",
                    file,
                    "$path/enum",
                    effStability,
                    forceNonWaivable,
                    "Enum value(s) removed: ${string.Join(", ", removed)}."
                )
            }
            if mode == DiffMode.PersistedEvent {
                let added = cc.Where(v -> !bc.Contains(v)).OrderBy(v -> v, StringComparer.Ordinal).ToArray()
                if added.Length > 0 {
                    Report(
                        "persisted-field-widened",
                        file,
                        "$path/enum",
                        effStability,
                        true,
                        "Persisted closed enum added value(s) older readers reject: ${string.Join(", ", added)}."
                    )
                }
            }
        } else if baseClosed != nil && candClosed == nil && mode == DiffMode.PersistedEvent {
            Report(
                "persisted-field-widened",
                file,
                "$path/enum",
                effStability,
                true,
                "Persisted closed enum/const constraint was removed."
            )
        }

        if let be = baseExt {
            if let ce = candExt {
                let removed = be.Where(v -> !ce.Contains(v)).OrderBy(v -> v, StringComparer.Ordinal).ToArray()
                if removed.Length > 0 {
                    Report(
                        "enum-narrowed",
                        file,
                        "$path/x-extensible-enum",
                        effStability,
                        forceNonWaivable,
                        "Extensible enum value(s) removed: ${string.Join(", ", removed)}."
                    )
                }
            } else if candClosed == nil {
                Report(
                    "enum-narrowed",
                    file,
                    "$path/x-extensible-enum",
                    effStability,
                    forceNonWaivable,
                    "Extensible enum known values were removed."
                )
            }
        }
    }

    private func DiffComposedPatterns(
        baseComposed ComposedSchema,
        candComposed ComposedSchema,
        file string,
        path string,
        effStability string,
        mode DiffMode,
        direction SchemaDirection
    ) {
        let basePats = baseComposed.Patterns
        let candPats = candComposed.Patterns
        if basePats.Count == 0 && candPats.Count == 0 {
            return
        }
        if basePats.Count <= 1 && candPats.Count <= 1 {
            let basePat = baseComposed.PrimaryPattern
            let candPat = candComposed.PrimaryPattern
            let rel = PatternCompat.Compare(basePat, candPat)
            if rel == PatternRelation.Equal {
                return
            }
            if mode == DiffMode.PersistedEvent {
                if rel == PatternRelation.Relaxed || rel == PatternRelation.Unknown {
                    Report(
                        "persisted-field-widened",
                        file,
                        "$path/pattern",
                        effStability,
                        true,
                        "Persisted field pattern widened/changed from '$basePat' to '$candPat'."
                    )
                } else {
                    Report(
                        "pattern-tightened",
                        file,
                        "$path/pattern",
                        effStability,
                        true,
                        "Persisted field pattern tightened from '$basePat' to '$candPat'."
                    )
                }
                return
            }
            if rel == PatternRelation.Relaxed {
                if direction == SchemaDirection.Response {
                    return
                }
                return
            }
            Report(
                "pattern-tightened",
                file,
                "$path/pattern",
                effStability,
                false,
                "Pattern constraint tightened from '$basePat' to '$candPat'."
            )
            return
        }

        // Multiple composed patterns (via allOf): check for newly added/tightened candidate patterns
        // and (in persisted mode) dropped/relaxed base patterns.
        for cp in candPats {
            var implied = false
            for bp in basePats {
                let rel = PatternCompat.Compare(bp, cp)
                if rel == PatternRelation.Equal || rel == PatternRelation.Relaxed {
                    implied = true
                    break
                }
            }
            if !implied {
                Report(
                    "pattern-tightened",
                    file,
                    "$path/pattern",
                    effStability,
                    mode == DiffMode.PersistedEvent,
                    "Additional or tightened pattern constraint '$cp' was added."
                )
            }
        }
        if mode == DiffMode.PersistedEvent {
            for bp in basePats {
                var preserved = false
                for cp in candPats {
                    let rel = PatternCompat.Compare(bp, cp)
                    if rel == PatternRelation.Equal || rel == PatternRelation.Tightened {
                        preserved = true
                        break
                    }
                }
                if !preserved {
                    Report(
                        "persisted-field-widened",
                        file,
                        "$path/pattern",
                        effStability,
                        true,
                        "Persisted pattern constraint '$bp' was removed or widened."
                    )
                }
            }
        }
    }

    private func DiffPersistedBounds(
        baseComposed ComposedSchema,
        candComposed ComposedSchema,
        file string,
        path string,
        effStability string
    ) {
        // Upper bounds: removing or increasing widens accepted values.
        if let bm = baseComposed.Maximum {
            if let cm = candComposed.Maximum {
                if cm > bm {
                    Report("persisted-field-widened", file, "$path/maximum", effStability, true, "Persisted maximum increased from $bm to $cm.")
                }
            } else if let cex = candComposed.ExclusiveMaximum {
                if cex > bm {
                    Report("persisted-field-widened", file, "$path/maximum", effStability, true, "Persisted maximum $bm relaxed to exclusiveMaximum $cex.")
                }
            } else {
                Report("persisted-field-widened", file, "$path/maximum", effStability, true, "Persisted maximum constraint ($bm) was removed.")
            }
        }
        if let bex = baseComposed.ExclusiveMaximum {
            if let cex = candComposed.ExclusiveMaximum {
                if cex > bex {
                    Report("persisted-field-widened", file, "$path/exclusiveMaximum", effStability, true, "Persisted exclusiveMaximum increased from $bex to $cex.")
                }
            } else if let cm = candComposed.Maximum {
                if cm >= bex {
                    Report("persisted-field-widened", file, "$path/exclusiveMaximum", effStability, true, "Persisted exclusiveMaximum $bex relaxed to maximum $cm.")
                }
            } else {
                Report("persisted-field-widened", file, "$path/exclusiveMaximum", effStability, true, "Persisted exclusiveMaximum constraint ($bex) was removed.")
            }
        }
        if let bmin = baseComposed.Minimum {
            if let cmin = candComposed.Minimum {
                if cmin < bmin {
                    Report("persisted-field-widened", file, "$path/minimum", effStability, true, "Persisted minimum decreased from $bmin to $cmin.")
                }
            } else if let cex = candComposed.ExclusiveMinimum {
                if cex < bmin {
                    Report("persisted-field-widened", file, "$path/minimum", effStability, true, "Persisted minimum $bmin relaxed to exclusiveMinimum $cex.")
                }
            } else {
                Report("persisted-field-widened", file, "$path/minimum", effStability, true, "Persisted minimum constraint ($bmin) was removed.")
            }
        }
        if let bexMin = baseComposed.ExclusiveMinimum {
            if let cexMin = candComposed.ExclusiveMinimum {
                if cexMin < bexMin {
                    Report("persisted-field-widened", file, "$path/exclusiveMinimum", effStability, true, "Persisted exclusiveMinimum decreased from $bexMin to $cexMin.")
                }
            } else if let cmin = candComposed.Minimum {
                if cmin <= bexMin {
                    Report("persisted-field-widened", file, "$path/exclusiveMinimum", effStability, true, "Persisted exclusiveMinimum $bexMin relaxed to minimum $cmin.")
                }
            } else {
                Report("persisted-field-widened", file, "$path/exclusiveMinimum", effStability, true, "Persisted exclusiveMinimum constraint ($bexMin) was removed.")
            }
        }
        if let bml = baseComposed.MaxLength {
            if let cml = candComposed.MaxLength {
                if cml > bml {
                    Report("persisted-field-widened", file, "$path/maxLength", effStability, true, "Persisted maxLength increased from $bml to $cml.")
                }
            } else {
                Report("persisted-field-widened", file, "$path/maxLength", effStability, true, "Persisted maxLength constraint ($bml) was removed.")
            }
        }
        if let bminl = baseComposed.MinLength {
            if bminl > 0 {
                if let cminl = candComposed.MinLength {
                    if cminl < bminl {
                        Report("persisted-field-widened", file, "$path/minLength", effStability, true, "Persisted minLength decreased from $bminl to $cminl.")
                    }
                } else {
                    Report("persisted-field-widened", file, "$path/minLength", effStability, true, "Persisted minLength constraint ($bminl) was removed.")
                }
            }
        }
        if let bmaxI = baseComposed.MaxItems {
            if let cmaxI = candComposed.MaxItems {
                if cmaxI > bmaxI {
                    Report("persisted-field-widened", file, "$path/maxItems", effStability, true, "Persisted maxItems increased from $bmaxI to $cmaxI.")
                }
            } else {
                Report("persisted-field-widened", file, "$path/maxItems", effStability, true, "Persisted maxItems constraint ($bmaxI) was removed.")
            }
        }
        // Only check non-tuple minItems here (tuple minItems is reported as persisted-tuple-item-removed).
        if baseComposed.TupleItems == nil {
            if let bminI = baseComposed.MinItems {
                if bminI > 0 {
                    if let cminI = candComposed.MinItems {
                        if cminI < bminI {
                            Report("persisted-field-widened", file, "$path/minItems", effStability, true, "Persisted minItems decreased from $bminI to $cminI.")
                        }
                    } else {
                        Report("persisted-field-widened", file, "$path/minItems", effStability, true, "Persisted minItems constraint ($bminI) was removed.")
                    }
                }
            }
        }
        if let bmaxP = baseComposed.MaxProperties {
            if let cmaxP = candComposed.MaxProperties {
                if cmaxP > bmaxP {
                    Report("persisted-field-widened", file, "$path/maxProperties", effStability, true, "Persisted maxProperties increased from $bmaxP to $cmaxP.")
                }
            } else {
                Report("persisted-field-widened", file, "$path/maxProperties", effStability, true, "Persisted maxProperties constraint ($bmaxP) was removed.")
            }
        }
        if let bminP = baseComposed.MinProperties {
            if bminP > 0 {
                if let cminP = candComposed.MinProperties {
                    if cminP < bminP {
                        Report("persisted-field-widened", file, "$path/minProperties", effStability, true, "Persisted minProperties decreased from $bminP to $cminP.")
                    }
                } else {
                    Report("persisted-field-widened", file, "$path/minProperties", effStability, true, "Persisted minProperties constraint ($bminP) was removed.")
                }
            }
        }
        if baseComposed.UniqueItems && !candComposed.UniqueItems {
            Report("persisted-field-widened", file, "$path/uniqueItems", effStability, true, "Persisted uniqueItems constraint was removed.")
        }
        if let bMult = baseComposed.MultipleOf {
            if let cMult = candComposed.MultipleOf {
                if Math.Abs(bMult % cMult) > 1e-9 && Math.Abs(bMult - cMult) > 1e-9 {
                    Report("persisted-field-widened", file, "$path/multipleOf", effStability, true, "Persisted multipleOf changed from $bMult to $cMult.")
                }
            } else {
                Report("persisted-field-widened", file, "$path/multipleOf", effStability, true, "Persisted multipleOf constraint ($bMult) was removed.")
            }
        }
    }

    private func DiffComposedObject(
        baseRoot JsonElement,
        baseComposed ComposedSchema,
        candRoot JsonElement,
        candComposed ComposedSchema,
        file string,
        path string,
        effStability string,
        mode DiffMode,
        direction SchemaDirection,
        versionBumped bool,
        activePairs HashSet[string]
    ) {
        let forceNonWaivable = mode == DiffMode.PersistedEvent
        let baseAddKind = baseComposed.AdditionalKind
        let candAddKind = candComposed.AdditionalKind

        // Tightening check (API & Persisted).
        if (baseAddKind == "open" && (candAddKind == "closed" || candAddKind == "typed")) ||
           (baseAddKind == "typed" && candAddKind == "closed") {
            Report(
                "additional-properties-tightened",
                file,
                "$path/additionalProperties",
                effStability,
                forceNonWaivable,
                "additionalProperties tightened from $baseAddKind to $candAddKind."
            )
        } else if mode == DiffMode.PersistedEvent &&
                  ((baseAddKind == "closed" && (candAddKind == "typed" || candAddKind == "open")) ||
                   (baseAddKind == "typed" && candAddKind == "open")) {
            // Widening check (Persisted mode).
            Report(
                "persisted-field-widened",
                file,
                "$path/additionalProperties",
                effStability,
                true,
                "Persisted additionalProperties widened from $baseAddKind to $candAddKind."
            )
        } else if baseAddKind == "typed" && candAddKind == "typed" &&
                  baseComposed.AdditionalSchemas.Count > 0 && candComposed.AdditionalSchemas.Count > 0 {
            DiffComposedNodes(
                baseRoot,
                ComposedSchema(baseRoot, baseComposed.AdditionalSchemas),
                candRoot,
                ComposedSchema(candRoot, candComposed.AdditionalSchemas),
                file,
                "$path/additionalProperties",
                effStability,
                mode,
                direction,
                versionBumped,
                activePairs
            )
        }

        if mode == DiffMode.PersistedEvent {
            DiffPersistedObjectFields(baseRoot, baseComposed, candRoot, candComposed, file, path, effStability, activePairs)
            return
        }

        // API mode properties and required fields.
        for propName, baseFrags in baseComposed.Fields {
            let propPath = "$path/properties/$propName"
            let propBaseComposed = ComposedSchema(baseRoot, baseFrags)
            let propStab = EffectiveComposedStability(propBaseComposed, effStability)
            let srcRef = baseComposed.FieldSources.GetValueOrDefault(propName, "")
            let inheritedFromSameRef = srcRef != "" && candComposed.DirectRefs.Contains(srcRef) && ApiShape.Resolve(candRoot, srcRef) != nil

            if !candComposed.Fields.TryGetValue(propName, out let candFrags) {
                if inheritedFromSameRef {
                    continue
                }
                if propStab == "stable" && versionBumped && IsComposedDeprecationWindowSatisfied(propBaseComposed) {
                    continue
                }
                Report("field-removed", file, propPath, propStab, false, "Field '$propName' was removed.")
                continue
            }

            // Always evaluate use-site required transitions BEFORE any ref-body deduplication!
            let wasRequired = baseComposed.Required.Contains(propName)
            let isRequiredNow = candComposed.Required.Contains(propName)
            let reqSrcBase = baseComposed.RequiredSources.GetValueOrDefault(propName, "")
            let reqSrcCand = candComposed.RequiredSources.GetValueOrDefault(propName, "")

            if !wasRequired && isRequiredNow {
                let reqFromSameRef = reqSrcCand != "" && baseComposed.DirectRefs.Contains(reqSrcCand) && ApiShape.Resolve(candRoot, reqSrcCand) != nil
                if !reqFromSameRef {
                    Report("field-made-required", file, propPath, effStability, false, "Optional field '$propName' was made required.")
                }
            } else if wasRequired && !isRequiredNow && (direction == SchemaDirection.Response || direction == SchemaDirection.Invariant) {
                let reqFromSameRef = reqSrcBase != "" && candComposed.DirectRefs.Contains(reqSrcBase) && ApiShape.Resolve(candRoot, reqSrcBase) != nil
                if !reqFromSameRef {
                    if !(propStab == "stable" && versionBumped && IsComposedDeprecationWindowSatisfied(propBaseComposed)) {
                        Report("field-made-optional", file, propPath, propStab, false, "Required response field '$propName' was made optional.")
                    }
                }
            }

            // Only skip recursing into the property body if BOTH sides came SOLELY from the exact same surviving $ref!
            let candSrcRef = candComposed.FieldSources.GetValueOrDefault(propName, "")
            if inheritedFromSameRef && candSrcRef == srcRef {
                continue
            }

            DiffComposedNodes(
                baseRoot,
                propBaseComposed,
                candRoot,
                ComposedSchema(candRoot, candFrags),
                file,
                propPath,
                effStability,
                mode,
                direction,
                versionBumped,
                activePairs
            )
        }

        // Check newly required fields that weren't in base properties or base required.
        for reqName in candComposed.Required {
            if baseComposed.Required.Contains(reqName) || baseComposed.Fields.ContainsKey(reqName) {
                continue
            }
            let srcRef = candComposed.RequiredSources.GetValueOrDefault(reqName, "")
            if srcRef != "" && baseComposed.DirectRefs.Contains(srcRef) && ApiShape.Resolve(candRoot, srcRef) != nil {
                continue
            }
            Report("required-field-added", file, "$path/properties/$reqName", effStability, false, "New required field '$reqName' was added.")
        }

        // Also check required names that weren't in base properties but WERE in base required (response/invariant weakening).
        if direction == SchemaDirection.Response || direction == SchemaDirection.Invariant {
            for reqName in baseComposed.Required {
                if baseComposed.Fields.ContainsKey(reqName) || candComposed.Required.Contains(reqName) {
                    continue
                }
                let srcRef = baseComposed.RequiredSources.GetValueOrDefault(reqName, "")
                if srcRef != "" && candComposed.DirectRefs.Contains(srcRef) && ApiShape.Resolve(candRoot, srcRef) != nil {
                    continue
                }
                Report("field-made-optional", file, "$path/properties/$reqName", effStability, false, "Required response field '$reqName' was made optional.")
            }
        }
    }

    private func DiffPersistedObjectFields(
        baseRoot JsonElement,
        baseComposed ComposedSchema,
        candRoot JsonElement,
        candComposed ComposedSchema,
        file string,
        path string,
        effStability string,
        activePairs HashSet[string]
    ) {
        let addedFields = List[PersistedAddedField]()
        for candName, candFrags in candComposed.Fields {
            if !baseComposed.Fields.ContainsKey(candName) {
                addedFields.Add(PersistedAddedField(candName, ComposedSchema(candRoot, candFrags)))
            }
        }

        let deprecatedCandidates = List[PersistedDeprecatedCandidate]()

        for propName, baseFrags in baseComposed.Fields {
            let propPath = "$path/properties/$propName"
            let baseProp = ComposedSchema(baseRoot, baseFrags)
            let propStab = EffectiveComposedStability(baseProp, effStability)
            let srcRef = baseComposed.FieldSources.GetValueOrDefault(propName, "")
            let inheritedFromSameRef = srcRef != "" && candComposed.DirectRefs.Contains(srcRef) && ApiShape.Resolve(candRoot, srcRef) != nil
            let wasRequired = baseComposed.Required.Contains(propName)

            if !candComposed.Fields.TryGetValue(propName, out let candFrags) {
                if inheritedFromSameRef {
                    continue
                }
                if wasRequired {
                    Report(
                        "required-persisted-field-removed",
                        file,
                        propPath,
                        propStab,
                        true,
                        "Required persisted field '$propName' was removed."
                    )
                } else if baseProp.Deprecated {
                    if !IsComposedDeprecationWindowSatisfied(baseProp) {
                        Report(
                            "required-persisted-field-removed",
                            file,
                            propPath,
                            propStab,
                            true,
                            "Deprecated persisted field '$propName' cannot be removed before its 2-month dual-write window expires (requires x-deprecated-since >= 2 months prior)."
                        )
                    }
                } else {
                    Report(
                        "field-removed",
                        file,
                        propPath,
                        propStab,
                        true,
                        "Persisted field '$propName' was removed."
                    )
                }
                continue
            }

            let candProp = ComposedSchema(candRoot, candFrags)
            let isRequiredNow = candComposed.Required.Contains(propName)
            let reqSrcBase = baseComposed.RequiredSources.GetValueOrDefault(propName, "")
            let reqSrcCand = candComposed.RequiredSources.GetValueOrDefault(propName, "")

            if wasRequired && !isRequiredNow {
                let reqFromSameRef = reqSrcBase != "" && candComposed.DirectRefs.Contains(reqSrcBase) && ApiShape.Resolve(candRoot, reqSrcBase) != nil
                if !reqFromSameRef {
                    if !candProp.Deprecated {
                        Report(
                            "required-persisted-field-removed",
                            file,
                            propPath,
                            propStab,
                            true,
                            "Required persisted field '$propName' became optional without 'deprecated: true' (dual-write rename required)."
                        )
                    } else {
                        deprecatedCandidates.Add(PersistedDeprecatedCandidate(propName, propPath, propStab, baseProp, candProp))
                    }
                }
            } else if wasRequired && isRequiredNow && !baseProp.Deprecated && candProp.Deprecated {
                Report(
                    "required-persisted-field-removed",
                    file,
                    propPath,
                    propStab,
                    true,
                    "Deprecated persisted field '$propName' is still required; dual-write rename requires making the old field optional."
                )
            } else if !wasRequired && isRequiredNow {
                let reqFromSameRef = reqSrcCand != "" && baseComposed.DirectRefs.Contains(reqSrcCand) && ApiShape.Resolve(candRoot, reqSrcCand) != nil
                if !reqFromSameRef {
                    Report(
                        "field-made-required",
                        file,
                        propPath,
                        effStability,
                        true,
                        "Optional persisted field '$propName' was made required."
                    )
                }
            }

            let candSrcRef = candComposed.FieldSources.GetValueOrDefault(propName, "")
            if inheritedFromSameRef && candSrcRef == srcRef {
                continue
            }

            DiffComposedNodes(
                baseRoot,
                baseProp,
                candRoot,
                candProp,
                file,
                propPath,
                effStability,
                DiffMode.PersistedEvent,
                SchemaDirection.Invariant,
                false,
                activePairs
            )
        }

        // Also catch outer allOf / sibling required removals for names not declared in properties.
        for reqName in baseComposed.Required {
            if baseComposed.Fields.ContainsKey(reqName) || candComposed.Required.Contains(reqName) {
                continue
            }
            let reqSrc = baseComposed.RequiredSources.GetValueOrDefault(reqName, "")
            if reqSrc != "" && candComposed.DirectRefs.Contains(reqSrc) && ApiShape.Resolve(candRoot, reqSrc) != nil {
                continue
            }
            Report(
                "required-persisted-field-removed",
                file,
                "$path/properties/$reqName",
                effStability,
                true,
                "Required persisted field '$reqName' lost required status."
            )
        }

        // 1-to-1 distinct, shape-compatible bipartite matching for dual-write persisted field renames.
        let claimedAdded = HashSet[string](StringComparer.Ordinal)
        let unmatchedCandidates = List[PersistedDeprecatedCandidate]()

        // First resolve explicit x-replaced-by annotations.
        for cand in deprecatedCandidates {
            let explicitTarget = cand.CandComposed.XReplacedBy
            if explicitTarget == "" {
                unmatchedCandidates.Add(cand)
                continue
            }
            let target = addedFields.FirstOrDefault(a -> a.Name == explicitTarget)
            if target == nil || claimedAdded.Contains(target.Name) ||
               !ArePersistedRenameShapesCompatible(baseRoot, cand.BaseComposed, candRoot, target.CandComposed) {
                Report(
                    "required-persisted-field-removed",
                    file,
                    cand.Path,
                    cand.Stability,
                    true,
                    "Required persisted field '${cand.Name}' declares x-replaced-by '$explicitTarget', which is not a distinct, newly added, shape-compatible replacement field."
                )
            } else {
                let _ = claimedAdded.Add(target.Name)
            }
        }

        // Next perform maximum 1-to-1 bipartite matching on remaining deprecated candidates vs unclaimed added fields.
        let remainingAdded = addedFields.Where(a -> !claimedAdded.Contains(a.Name)).ToList()
        if unmatchedCandidates.Count > 0 {
            let assignedAddedToCand = Dictionary[int32, int32]()
            let matchedCandIndices = HashSet[int32]()
            for ci in 0 ... unmatchedCandidates.Count {
                let visitedAdded = HashSet[int32]()
                if TryMatchPersistedRename(ci, unmatchedCandidates, remainingAdded, baseRoot, candRoot, visitedAdded, assignedAddedToCand) {
                    let _ = matchedCandIndices.Add(ci)
                }
            }
            for ai, _ in assignedAddedToCand {
                let _ = claimedAdded.Add(remainingAdded[ai].Name)
            }
            for ci in 0 ... unmatchedCandidates.Count {
                if !matchedCandIndices.Contains(ci) {
                    let cand = unmatchedCandidates[ci]
                    Report(
                        "required-persisted-field-removed",
                        file,
                        cand.Path,
                        cand.Stability,
                        true,
                        "Required persisted field '${cand.Name}' became optional without a distinct, shape-compatible dual-write replacement field."
                    )
                }
            }
        }

        // Newly required persisted fields are only allowed when matched 1-to-1 as a dual-write replacement.
        for reqName in candComposed.Required.OrderBy(r -> r, StringComparer.Ordinal) {
            if baseComposed.Required.Contains(reqName) || baseComposed.Fields.ContainsKey(reqName) {
                continue
            }
            if claimedAdded.Contains(reqName) {
                continue
            }
            let srcRef = candComposed.RequiredSources.GetValueOrDefault(reqName, "")
            if srcRef != "" && baseComposed.DirectRefs.Contains(srcRef) && ApiShape.Resolve(candRoot, srcRef) != nil {
                continue
            }
            Report(
                "required-field-added",
                file,
                "$path/properties/$reqName",
                effStability,
                true,
                "New required field '$reqName' was added to a persistable event."
            )
        }
    }

    private func TryMatchPersistedRename(
        candIdx int32,
        candidates List[PersistedDeprecatedCandidate],
        added List[PersistedAddedField],
        baseRoot JsonElement,
        candRoot JsonElement,
        visitedAdded HashSet[int32],
        assignedAddedToCand Dictionary[int32, int32]
    ) bool {
        let candidate = candidates[candIdx]
        for ai in 0 ... added.Count {
            if !visitedAdded.Add(ai) {
                continue
            }
            if !ArePersistedRenameShapesCompatible(baseRoot, candidate.BaseComposed, candRoot, added[ai].CandComposed) {
                continue
            }
            if !assignedAddedToCand.TryGetValue(ai, out let prevCand) ||
               TryMatchPersistedRename(prevCand, candidates, added, baseRoot, candRoot, visitedAdded, assignedAddedToCand) {
                assignedAddedToCand[ai] = candIdx
                return true
            }
        }
        return false
    }

    private func ArePersistedRenameShapesCompatible(
        baseRoot JsonElement,
        oldShape ComposedSchema,
        candRoot JsonElement,
        newShape ComposedSchema
    ) bool {
        if oldShape.IsNullable != newShape.IsNullable {
            return false
        }
        if oldShape.XType != newShape.XType || oldShape.XMoney != newShape.XMoney {
            return false
        }
        if !SetEquals(oldShape.Types, newShape.Types) {
            return false
        }
        if let oldEnum = oldShape.ClosedEnum {
            if let newEnum = newShape.ClosedEnum {
                if !SetEquals(oldEnum, newEnum) {
                    return false
                }
            } else {
                return false
            }
        } else if newShape.ClosedEnum != nil {
            return false
        }
        if oldShape.IsArrayLike != newShape.IsArrayLike || oldShape.IsObjectLike != newShape.IsObjectLike {
            return false
        }
        if let oldTuple = oldShape.TupleItems {
            if let newTuple = newShape.TupleItems {
                if oldTuple.Count != newTuple.Count {
                    return false
                }
                for i in 0 ... oldTuple.Count {
                    if !ArePersistedRenameShapesCompatible(baseRoot, ComposedSchema(baseRoot, oldTuple[i]), candRoot, ComposedSchema(candRoot, newTuple[i])) {
                        return false
                    }
                }
            } else {
                return false
            }
        } else if oldShape.HomogeneousItems.Count > 0 && newShape.HomogeneousItems.Count > 0 {
            if !ArePersistedRenameShapesCompatible(baseRoot, ComposedSchema(baseRoot, oldShape.HomogeneousItems), candRoot, ComposedSchema(candRoot, newShape.HomogeneousItems)) {
                return false
            }
        }
        return true
    }

    private func DiffComposedArray(
        baseRoot JsonElement,
        baseComposed ComposedSchema,
        candRoot JsonElement,
        candComposed ComposedSchema,
        file string,
        path string,
        effStability string,
        mode DiffMode,
        direction SchemaDirection,
        versionBumped bool,
        activePairs HashSet[string]
    ) {
        let forceNonWaivable = mode == DiffMode.PersistedEvent

        if let bt = baseComposed.TupleItems {
            let ct = candComposed.TupleItems
            if ct == nil {
                if mode == DiffMode.PersistedEvent {
                    Report("persisted-tuple-item-removed", file, "$path/items", effStability, true, "Persisted tuple items were removed.")
                } else {
                    Report("type-changed", file, "$path/items", effStability, false, "Tuple items schema was removed.")
                }
                return
            }
            if ct.Count < bt.Count {
                if mode == DiffMode.PersistedEvent {
                    Report(
                        "persisted-tuple-item-removed",
                        file,
                        "$path/items",
                        effStability,
                        true,
                        "Persisted tuple shrunk from ${bt.Count} to ${ct.Count} item(s)."
                    )
                } else {
                    Report("field-removed", file, "$path/items", effStability, false, "Tuple shrunk from ${bt.Count} to ${ct.Count} item(s).")
                }
            } else {
                if mode == DiffMode.PersistedEvent && ct.Count > bt.Count && baseComposed.AdditionalItemsKind == "closed" {
                    Report(
                        "persisted-field-widened",
                        file,
                        "$path/items",
                        effStability,
                        true,
                        "Persisted fixed tuple added item(s) while base had additionalItems: false."
                    )
                }
                if mode == DiffMode.PersistedEvent {
                    if let baseMin = baseComposed.MinItems {
                        if baseMin > 0 {
                            if let candMin = candComposed.MinItems {
                                if candMin < baseMin {
                                    Report("persisted-tuple-item-removed", file, "$path/minItems", effStability, true, "Persisted tuple minItems was reduced below $baseMin.")
                                }
                            } else {
                                Report("persisted-tuple-item-removed", file, "$path/minItems", effStability, true, "Persisted tuple minItems ($baseMin) was removed.")
                            }
                        }
                    }
                }
            }

            // Check additionalItems widening on persisted tuples (e.g., removing additionalItems: false!).
            if mode == DiffMode.PersistedEvent {
                let bAdd = baseComposed.AdditionalItemsKind
                let cAdd = candComposed.AdditionalItemsKind
                if (bAdd == "closed" && (cAdd == "typed" || cAdd == "open")) ||
                   (bAdd == "typed" && cAdd == "open") {
                    Report(
                        "persisted-field-widened",
                        file,
                        "$path/additionalItems",
                        effStability,
                        true,
                        "Persisted tuple additionalItems widened from $bAdd to $cAdd."
                    )
                } else if bAdd == "typed" && cAdd == "typed" {
                    if let bSchema = baseComposed.AdditionalItemsSchema, let cSchema = candComposed.AdditionalItemsSchema {
                        DiffSchemaNode(baseRoot, bSchema, candRoot, cSchema, file, "$path/additionalItems", effStability, mode, direction, versionBumped, activePairs)
                    }
                }
            }

            let shared = Math.Min(bt.Count, ct.Count)
            for i in 0 ... shared {
                DiffSchemaNode(baseRoot, bt[i], candRoot, ct[i], file, "$path/items/$i", effStability, mode, direction, versionBumped, activePairs)
            }
            return
        }

        if candComposed.TupleItems != nil {
            Report("type-changed", file, "$path/items", effStability, forceNonWaivable, "Homogeneous array changed to tuple items.")
            return
        }

        // Homogeneous array items.
        let baseHasConstrainedItems = baseComposed.HomogeneousItems.Count > 0
        let candHasConstrainedItems = candComposed.HomogeneousItems.Count > 0
        if baseHasConstrainedItems && candHasConstrainedItems {
            DiffComposedNodes(
                baseRoot,
                ComposedSchema(baseRoot, baseComposed.HomogeneousItems),
                candRoot,
                ComposedSchema(candRoot, candComposed.HomogeneousItems),
                file,
                "$path/items",
                effStability,
                mode,
                direction,
                versionBumped,
                activePairs
            )
        } else if baseHasConstrainedItems && !candHasConstrainedItems && mode == DiffMode.PersistedEvent {
            // Covers items omitted, items: true, and items: {}.
            Report("persisted-field-widened", file, "$path/items", effStability, true, "Persisted array widened item schema to unconstrained.")
        } else if !baseHasConstrainedItems && candHasConstrainedItems {
            Report("type-changed", file, "$path/items", effStability, forceNonWaivable, "Array added item schema constraint.")
        }
    }

    private func DetectDiscriminatorProperty(root JsonElement, branches List[JsonElement]) string {
        for candidate in []string{"kind", "type"} {
            var allHave = true
            let seen = HashSet[string](StringComparer.Ordinal)
            for branch in branches {
                let tag = ExtractBranchDiscriminator(root, branch, candidate)
                if tag == "" || !seen.Add(tag) {
                    allHave = false
                    break
                }
            }
            if allHave && seen.Count > 0 {
                return candidate
            }
        }
        return ""
    }

    private func ExtractBranchDiscriminator(root JsonElement, branch JsonElement, propName string) string {
        let composed = ComposedSchema(root, branch)
        return ExtractEnvelopeStringConst(root, composed, propName)
    }

    private func FindBestMatchingBranch(
        sourceRoot JsonElement,
        sourceBranch JsonElement,
        targetRoot JsonElement,
        targetBranches List[JsonElement],
        alreadyMatched HashSet[int32]
    ) int32 {
        let srcComposed = ComposedSchema(sourceRoot, sourceBranch)
        let srcSig = BranchSignature(sourceRoot, sourceBranch)

        var bestIdx int32 = -1
        var bestScore int32 = -1

        for i in 0 ... targetBranches.Count {
            if alreadyMatched.Contains(i) {
                continue
            }
            let tgtBranch = targetBranches[i]
            let tgtComposed = ComposedSchema(targetRoot, tgtBranch)
            let tgtSig = BranchSignature(targetRoot, tgtBranch)

            var score int32 = 0
            if srcComposed.DirectRef != "" && srcComposed.DirectRef == tgtComposed.DirectRef {
                score += 100
            }
            if srcSig == tgtSig {
                score += 50
            }
            if srcComposed.Types.Count > 0 && SetEquals(srcComposed.Types, tgtComposed.Types) {
                score += 20
            } else if srcComposed.Types.Count > 0 && tgtComposed.Types.Count > 0 {
                // Incompatible primary types cannot match.
                continue
            }

            // For object branches, score by shared property and required field names.
            if srcComposed.IsObjectLike && tgtComposed.IsObjectLike && srcComposed.Fields.Count > 0 && tgtComposed.Fields.Count > 0 {
                var shared = 0
                for k in srcComposed.Fields.Keys {
                    if tgtComposed.Fields.ContainsKey(k) {
                        shared++
                    }
                }
                if shared == 0 {
                    // Completely disjoint object alternatives should NOT be paired as edits of each other.
                    continue
                }
                score += shared * 15
            }

            if score > bestScore {
                bestScore = score
                bestIdx = i
            }
        }
        return bestIdx
    }

    private func BranchSignature(root JsonElement, branch JsonElement) string {
        let pointer = Text(branch, "$$ref")
        if pointer != "" {
            return "ref:$pointer"
        }
        let composed = ComposedSchema(root, branch)
        if let closed = composed.ClosedEnum {
            if closed.Count == 1 {
                for token in closed {
                    return "const:$token"
                }
            }
        }
        if composed.Types.Count > 0 {
            return "type:${string.Join("|", composed.Types.OrderBy(t -> t, StringComparer.Ordinal))}"
        }
        return "raw:${CanonicalJson.Token(branch)}"
    }

    private func IsGroupDeprecationWindowSatisfied(grp ApiGroupEntry, leaves Dictionary[string, ApiLeafEntry]) bool {
        if !grp.HasStableLeaf {
            return IsLeafDeprecationWindowSatisfied(grp.Node)
        }
        for leafKey in grp.LeafMethods {
            if leaves.TryGetValue(leafKey, out let leaf) && leaf.Stability == "stable" {
                if !IsLeafDeprecationWindowSatisfied(leaf.Schema) {
                    return false
                }
            }
        }
        return true
    }

    private func IsLeafDeprecationWindowSatisfied(leafSchema JsonElement) bool {
        if leafSchema.ValueKind != JsonValueKind.Object {
            return false
        }
        if !leafSchema.TryGetProperty("deprecated", out let dep) || dep.ValueKind != JsonValueKind.True {
            return false
        }
        let ds = Text(leafSchema, "x-deprecated-since")
        let effectiveDs = if ds != "" { ds } else { Text(leafSchema, "deprecatedSince") }
        return IsDateAtLeastTwoMonthsAgo(effectiveDs)
    }

    private func IsNodeDeprecationWindowSatisfied(root JsonElement, node JsonElement) bool {
        return IsComposedDeprecationWindowSatisfied(ComposedSchema(root, node))
    }

    private func IsComposedDeprecationWindowSatisfied(composed ComposedSchema) bool {
        return composed.Deprecated && IsDateAtLeastTwoMonthsAgo(composed.DeprecatedSince)
    }

    private func IsDateAtLeastTwoMonthsAgo(rawDate string) bool {
        if string.IsNullOrWhiteSpace(rawDate) {
            return false
        }
        let today = DateOnly.FromDateTime(asOf.UtcDateTime)
        if DateOnly.TryParseExact(rawDate.Trim(), "yyyy-MM-dd", CultureInfo.InvariantCulture, DateTimeStyles.None, out let d) {
            return d.AddMonths(2) <= today
        }
        if DateTimeOffset.TryParse(rawDate.Trim(), CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal | DateTimeStyles.AdjustToUniversal, out let dto) {
            return DateOnly.FromDateTime(dto.UtcDateTime).AddMonths(2) <= today
        }
        return false
    }

    private func IsPersistedTypeWidened(baseTypes HashSet[string], candTypes HashSet[string]) bool {
        if baseTypes.Count == 0 {
            return false
        }
        if candTypes.Count == 0 {
            return true
        }
        for ct in candTypes {
            if !baseTypes.Contains(ct) {
                return true
            }
        }
        return false
    }

    private func FormatTypeSet(types HashSet[string]) string {
        if types.Count == 0 {
            return "any"
        }
        return string.Join("|", types.OrderBy(t -> t, StringComparer.Ordinal))
    }

    private func EffectiveComposedStability(composed ComposedSchema, inherited string) string {
        if composed.ExplicitXStability == "experimental" {
            return "experimental"
        }
        if composed.ExplicitXStability == "stable" {
            return "stable"
        }
        return inherited
    }

    private func EffectiveNodeStability(node JsonElement, inherited string) string {
        let xs = Text(node, "x-stability")
        if xs == "experimental" {
            return "experimental"
        }
        if xs == "stable" {
            return "stable"
        }
        return inherited
    }

    private func IsUnderAny(path string, ancestors List[string]) bool {
        for ancestor in ancestors {
            if path == ancestor || path.StartsWith("$ancestor/", StringComparison.Ordinal) {
                return true
            }
        }
        return false
    }

    private func SetEquals(a HashSet[string], b HashSet[string]) bool {
        return a.Count == b.Count && a.IsSubsetOf(b)
    }

    private func HasProperty(node JsonElement, name string) bool {
        return node.ValueKind == JsonValueKind.Object && node.TryGetProperty(name, out _)
    }
}

func IsLocalDefinitionPointer(pointer string) bool {
    return LocalDefinitionName(pointer) != nil
}

func LocalDefinitionName(pointer string) string? {
    if !pointer.StartsWith("#/", StringComparison.Ordinal) {
        return nil
    }
    let parts = Uri.UnescapeDataString(pointer).Split('/')
    if parts.Length == 3 && parts[0] == "#" && (parts[1] == "definitions" || parts[1] == "$$defs") {
        return parts[2].Replace("~1", "/").Replace("~0", "~")
    }
    return nil
}
