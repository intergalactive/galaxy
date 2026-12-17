package Galaxy.Tools.SchemaGen

import System
import System.Collections.Generic
import System.Globalization
import System.IO
import System.Linq
import System.Text
import System.Text.Json

internal enum DiffMode { Api, PersistedEvent }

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
    internal let LeafMethods List[string] = List[string]()
    internal var HasStableLeaf bool = false
    internal var HasAnyLeaf bool = false

    internal init(topGroup string, jsonPath string, dottedPrefix string, depth int32, explicitStability string) {
        TopGroup = topGroup
        JsonPath = jsonPath
        DottedPrefix = dottedPrefix
        Depth = depth
        ExplicitStability = explicitStability
    }
}

internal class EventEntry {
    internal let Tag string
    internal let JsonPath string
    internal let Branch JsonElement
    internal let DataSchema JsonElement
    internal let AlwaysEphemeral bool
    internal let ExplicitStability string
    internal let EffectiveStability string

    internal init(
        tag string,
        jsonPath string,
        branch JsonElement,
        dataSchema JsonElement,
        alwaysEphemeral bool,
        explicitStability string,
        effectiveStability string
    ) {
        Tag = tag
        JsonPath = jsonPath
        Branch = branch
        DataSchema = dataSchema
        AlwaysEphemeral = alwaysEphemeral
        ExplicitStability = explicitStability
        EffectiveStability = effectiveStability
    }
}

internal class FlattenedObjectShape {
    internal let Fields Dictionary[string, JsonElement] = Dictionary[string, JsonElement](StringComparer.Ordinal)
    internal let FieldSources Dictionary[string, string] = Dictionary[string, string](StringComparer.Ordinal)
    internal let Required HashSet[string] = HashSet[string](StringComparer.Ordinal)
    internal let RequiredSources Dictionary[string, string] = Dictionary[string, string](StringComparer.Ordinal)
    internal let DirectRefs HashSet[string] = HashSet[string](StringComparer.Ordinal)
    internal var Additional JsonElement = default(JsonElement)
    internal var HasAdditional bool = false
    private let seenRefs HashSet[string] = HashSet[string](StringComparer.Ordinal)

    internal init(root JsonElement, schema JsonElement) {
        Collect(root, schema, true, "")
    }

    private func Collect(root JsonElement, schema JsonElement, collectRequired bool, currentRef string) {
        if schema.ValueKind != JsonValueKind.Object {
            return
        }
        let pointer = Text(schema, "$$ref")
        if pointer != "" {
            if currentRef == "" && IsLocalDefinitionPointer(pointer) {
                let _ = DirectRefs.Add(pointer)
            }
            if seenRefs.Add(pointer) {
                if let target = ApiShape.Resolve(root, pointer) {
                    let refTag = if currentRef != "" { currentRef } else if IsLocalDefinitionPointer(pointer) { pointer } else { "" }
                    Collect(root, target, collectRequired, refTag)
                }
            }
        }
        let allOf = Field(schema, "allOf")
        if allOf.ValueKind == JsonValueKind.Array {
            for part in allOf.EnumerateArray() {
                Collect(root, part, collectRequired, currentRef)
            }
        }
        let props = Field(schema, "properties")
        if props.ValueKind == JsonValueKind.Object {
            for entry in props.EnumerateObject() {
                Fields[entry.Name] = entry.Value
                FieldSources[entry.Name] = currentRef
            }
        }
        if schema.TryGetProperty("additionalProperties", out let extra) {
            Additional = extra
            HasAdditional = true
        }
        let req = Field(schema, "required")
        if collectRequired && req.ValueKind == JsonValueKind.Array {
            for item in req.EnumerateArray() {
                if item.ValueKind == JsonValueKind.String {
                    let name = item.GetString()!!
                    let _ = Required.Add(name)
                    if !RequiredSources.ContainsKey(name) || currentRef == "" {
                        RequiredSources[name] = currentRef
                    }
                }
            }
        }
    }
}

internal class SchemaDiffEngine {
    private let hasBreakOk bool
    private let findings List[CompatFinding] = List[CompatFinding]()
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
        "contentSchema", "deprecated", "x-stability", "x-feature", "x-secret",
        "x-extensible-enum", "x-type", "x-money"
    }

    internal init(hasBreakOk bool) {
        this.hasBreakOk = hasBreakOk
    }

    internal func Finish() []CompatFinding {
        return findings
            .OrderBy(f -> f.File, StringComparer.Ordinal)
            .ThenBy(f -> f.Path, StringComparer.Ordinal)
            .ThenBy(f -> f.Kind, StringComparer.Ordinal)
            .ThenBy(f -> f.Message, StringComparer.Ordinal)
            .ToArray()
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

    internal func DiffRemovedRemoteDocument(file string, baseRoot JsonElement) {
        let beforeCount = findings.Count
        using let emptyDoc = JsonDocument.Parse("{}")
        DiffApiDocument(file, baseRoot, emptyDoc.RootElement, true)
        if findings.Count == beforeCount {
            Report("group-removed", file, "", "stable", false, "Remote schema file '$file' was removed.")
        }
    }

    internal func DiffDefinitionsDocument(file string, baseRoot JsonElement, candRoot JsonElement) {
        let defStabilities = Dictionary[string, string](StringComparer.Ordinal)
        for key in []string{"definitions", "$$defs"} {
            let defs = Field(baseRoot, key)
            if defs.ValueKind == JsonValueKind.Object {
                for item in defs.EnumerateObject() {
                    let st = if Text(item.Value, "x-stability") == "experimental" { "experimental" } else { "stable" }
                    defStabilities[item.Name] = st
                }
            }
        }
        DiffDefinitionsMap(file, baseRoot, candRoot, defStabilities, nil)
    }

    internal func DiffApiDocument(file string, baseRoot JsonElement, candRoot JsonElement, allowCustomGroups bool) {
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
            let topEntry = ApiGroupEntry(group, "/$group", "", 0, Text(baseGroupNode, "x-stability"))
            baseGroups.Add(topEntry)
            ExtractGroupTree(group, baseGroupNode, "/$group", "", 1, topEntry, baseGroups, baseLeaves)

            let candGroupNode = Field(candRoot, group)
            if candGroupNode.ValueKind == JsonValueKind.Object {
                let _ = candGroupPaths.Add("/$group")
                let dummyTop = ApiGroupEntry(group, "/$group", "", 0, "")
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
                Report("group-removed", file, grp.JsonPath, stability, false, "API group '${grp.JsonPath.TrimStart('/')}' was removed.")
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
                Report("method-removed", file, baseLeaf.JsonPath, baseLeaf.Stability, false, "Method '${baseLeaf.RpcMethod}' was removed from '${baseLeaf.TopGroup}'.")
                continue
            }
            DiffApiLeaf(file, baseRoot, baseLeaf, candRoot, candLeaf)
        }

        // Compute definition stabilities from base leaves and diff definitions.
        let defStabilities = ComputeApiDefinitionStabilities(baseRoot, baseLeaves.Values)
        DiffDefinitionsMap(file, baseRoot, candRoot, defStabilities, nil)

        // If a remote schema declares root-level properties/unions outside RPC groups, diff root too.
        if allowCustomGroups && (HasProperty(baseRoot, "properties") || HasProperty(baseRoot, "required") || HasProperty(baseRoot, "oneOf") || HasProperty(baseRoot, "anyOf")) {
            let rootStab = if Text(baseRoot, "x-stability") == "experimental" { "experimental" } else { "stable" }
            DiffSchemaNode(baseRoot, baseRoot, candRoot, candRoot, file, "", rootStab, DiffMode.Api, HashSet[string](StringComparer.Ordinal))
        }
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
                let subGroup = ApiGroupEntry(topGroup, childPath, "$dotted.", depth, Text(child, "x-stability"))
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

    private func DiffApiLeaf(file string, baseRoot JsonElement, baseLeaf ApiLeafEntry, candRoot JsonElement, candLeaf ApiLeafEntry) {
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
        let baseHasParams = HasProperty(baseLeaf.Schema, "params")
        let candHasParams = HasProperty(candLeaf.Schema, "params")
        if !baseHasParams && candHasParams {
            let candParams = Field(candLeaf.Schema, "params")
            let candShape = FlattenedObjectShape(candRoot, candParams)
            if candShape.Required.Count > 0 {
                let reqList = string.Join(", ", candShape.Required.OrderBy(r -> r, StringComparer.Ordinal))
                Report(
                    "params-added-required",
                    file,
                    "${candLeaf.JsonPath}/params",
                    effStability,
                    false,
                    "Method '${baseLeaf.RpcMethod}' previously took no params and now requires: $reqList."
                )
            }
        } else if baseHasParams && !candHasParams {
            let baseParams = Field(baseLeaf.Schema, "params")
            let baseShape = FlattenedObjectShape(baseRoot, baseParams)
            for propName, propSchema in baseShape.Fields {
                let propStab = EffectiveNodeStability(propSchema, effStability)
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
                HashSet[string](StringComparer.Ordinal)
            )
        }

        let baseHasResult = HasProperty(baseLeaf.Schema, "result")
        let candHasResult = HasProperty(candLeaf.Schema, "result")
        if baseHasResult && !candHasResult {
            Report(
                "result-removed",
                file,
                "${baseLeaf.JsonPath}/result",
                effStability,
                false,
                "Method '${baseLeaf.RpcMethod}' removed its result schema."
            )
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
                HashSet[string](StringComparer.Ordinal)
            )
        }
    }

    private func ComputeApiDefinitionStabilities(
        baseRoot JsonElement,
        leaves IEnumerable[ApiLeafEntry]
    ) Dictionary[string, string] {
        let stableRefs = HashSet[string](StringComparer.Ordinal)
        let expRefs = HashSet[string](StringComparer.Ordinal)
        for leaf in leaves {
            for part in []string{"params", "result"} {
                if HasProperty(leaf.Schema, part) {
                    CollectReachableDefinitions(baseRoot, Field(leaf.Schema, part), leaf.Stability, stableRefs, expRefs, HashSet[string](StringComparer.Ordinal))
                }
            }
        }
        let result = Dictionary[string, string](StringComparer.Ordinal)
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
                result[item.Name] = stability
            }
        }
        return result
    }

    private func CollectReachableDefinitions(
        root JsonElement,
        node JsonElement,
        inheritedStability string,
        stableRefs HashSet[string],
        expRefs HashSet[string],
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
            }
            let visitKey = "$eff::$pointer"
            if visited.Add(visitKey) {
                if let target = ApiShape.Resolve(root, pointer) {
                    CollectReachableDefinitions(root, target, eff, stableRefs, expRefs, visited)
                }
            }
        }
        for key in []string{"properties", "patternProperties", "dependentSchemas"} {
            let section = Field(node, key)
            if section.ValueKind == JsonValueKind.Object {
                for item in section.EnumerateObject() {
                    CollectReachableDefinitions(root, item.Value, eff, stableRefs, expRefs, visited)
                }
            }
        }
        for key in []string{"allOf", "anyOf", "oneOf", "prefixItems"} {
            let arr = Field(node, key)
            if arr.ValueKind == JsonValueKind.Array {
                for item in arr.EnumerateArray() {
                    CollectReachableDefinitions(root, item, eff, stableRefs, expRefs, visited)
                }
            }
        }
        let items = Field(node, "items")
        if items.ValueKind == JsonValueKind.Array {
            for item in items.EnumerateArray() {
                CollectReachableDefinitions(root, item, eff, stableRefs, expRefs, visited)
            }
        } else if items.ValueKind == JsonValueKind.Object {
            CollectReachableDefinitions(root, items, eff, stableRefs, expRefs, visited)
        }
        let addProps = Field(node, "additionalProperties")
        if addProps.ValueKind == JsonValueKind.Object {
            CollectReachableDefinitions(root, addProps, eff, stableRefs, expRefs, visited)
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
        let addProps = Field(node, "additionalProperties")
        if addProps.ValueKind == JsonValueKind.Object {
            CollectAllReferencedDefinitions(root, addProps, found, visited)
        }
    }

    private func DiffDefinitionsMap(
        file string,
        baseRoot JsonElement,
        candRoot JsonElement,
        defStabilities Dictionary[string, string],
        persistedDefs HashSet[string]?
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
                let isPersisted = persistedDefs != nil && persistedDefs.Contains(defName)
                var candDef = default(JsonElement)
                var found = false
                if candDefs.ValueKind == JsonValueKind.Object && candDefs.TryGetProperty(defName, out candDef) {
                    found = true
                } else if candAltDefs.ValueKind == JsonValueKind.Object && candAltDefs.TryGetProperty(defName, out candDef) {
                    found = true
                }
                if !found {
                    Report("definition-removed", file, "/$key/$defName", stability, isPersisted, "Definition '$defName' was removed.")
                    continue
                }
                let mode = if isPersisted { DiffMode.PersistedEvent } else { DiffMode.Api }
                DiffSchemaNode(baseRoot, item.Value, candRoot, candDef, file, "/$key/$defName", stability, mode, HashSet[string](StringComparer.Ordinal))
            }
        }
    }

    internal func DiffSessionEvents(file string, baseRoot JsonElement, candRoot JsonElement) {
        let baseEvents = ExtractSessionEvents(baseRoot)
        let candEvents = ExtractSessionEvents(candRoot)

        // Identify which definitions in session-events.schema.json belong to persistable events.
        let persistedDefs = HashSet[string](StringComparer.Ordinal)
        let _ = persistedDefs.Add("SessionEventEnvelope")
        let stableDefs = HashSet[string](StringComparer.Ordinal)
        let expDefs = HashSet[string](StringComparer.Ordinal)
        for _, ev in baseEvents {
            if !ev.AlwaysEphemeral {
                CollectAllReferencedDefinitions(baseRoot, ev.DataSchema, persistedDefs, HashSet[string](StringComparer.Ordinal))
            }
            CollectReachableDefinitions(baseRoot, ev.DataSchema, ev.EffectiveStability, stableDefs, expDefs, HashSet[string](StringComparer.Ordinal))
        }

        let defStabilities = Dictionary[string, string](StringComparer.Ordinal)
        for key in []string{"definitions", "$$defs"} {
            let defs = Field(baseRoot, key)
            if defs.ValueKind != JsonValueKind.Object {
                continue
            }
            for item in defs.EnumerateObject() {
                let explicit = Text(item.Value, "x-stability")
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
            }
        }

        DiffDefinitionsMap(file, baseRoot, candRoot, defStabilities, persistedDefs)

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

            let mode = if !baseEv.AlwaysEphemeral { DiffMode.PersistedEvent } else { DiffMode.Api }
            if baseEv.DataSchema.ValueKind != JsonValueKind.Undefined && candEv.DataSchema.ValueKind != JsonValueKind.Undefined {
                DiffSchemaNode(
                    baseRoot,
                    baseEv.DataSchema,
                    candRoot,
                    candEv.DataSchema,
                    file,
                    "${candEv.JsonPath}/properties/data",
                    baseEv.EffectiveStability,
                    mode,
                    HashSet[string](StringComparer.Ordinal)
                )
            }
        }
    }

    private func ExtractSessionEvents(root JsonElement) SortedDictionary[string, EventEntry] {
        let result = SortedDictionary[string, EventEntry](StringComparer.Ordinal)
        let eventsMap = Field(root, "events")
        if eventsMap.ValueKind == JsonValueKind.Object {
            for item in eventsMap.EnumerateObject() {
                let tag = item.Name
                let node = item.Value
                let explicitStab = ReadEventExplicitStability(node)
                let effStab = if explicitStab == "experimental" { "experimental" } else { "stable" }
                let shape = FlattenedObjectShape(root, node)
                let dataSchema = if shape.Fields.ContainsKey("data") { shape.Fields["data"] } else { node }
                let alwaysEph = IsAlwaysEphemeralBranch(root, node)
                result[tag] = EventEntry(tag, "/events/$tag", node, dataSchema, alwaysEph, explicitStab, effStab)
            }
        }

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
                let tag = Discriminator(root, branch, "type")
                if tag != "" && !result.ContainsKey(tag) {
                    let shape = FlattenedObjectShape(root, branch)
                    let dataSchema = if shape.Fields.ContainsKey("data") { shape.Fields["data"] } else { default(JsonElement) }
                    let explicitStab = ReadEventExplicitStability(branch)
                    let effStab = if explicitStab == "experimental" { "experimental" } else { "stable" }
                    let alwaysEph = IsAlwaysEphemeralBranch(root, branch)
                    result[tag] = EventEntry(tag, "$basePath/oneOf/$idx", branch, dataSchema, alwaysEph, explicitStab, effStab)
                }
                idx++
            }
        }
        return result
    }

    private func ReadEventExplicitStability(node JsonElement) string {
        let s = Text(node, "stability")
        if s == "stable" || s == "experimental" {
            return s
        }
        let xs = Text(node, "x-stability")
        if xs == "stable" || xs == "experimental" {
            return xs
        }
        return ""
    }

    private func IsAlwaysEphemeralBranch(root JsonElement, branch JsonElement) bool {
        if branch.ValueKind == JsonValueKind.Object &&
           branch.TryGetProperty("ephemeral", out let metaFlag) &&
           metaFlag.ValueKind == JsonValueKind.True {
            return true
        }
        let shape = FlattenedObjectShape(root, branch)
        if !shape.Required.Contains("ephemeral") || !shape.Fields.TryGetValue("ephemeral", out let ephField) {
            return false
        }
        let resolved = ResolveSchemaSafe(root, ephField)
        if resolved.ValueKind != JsonValueKind.Object {
            return false
        }
        if resolved.TryGetProperty("const", out let c) && c.ValueKind == JsonValueKind.True {
            return true
        }
        if resolved.TryGetProperty("enum", out let e) && e.ValueKind == JsonValueKind.Array && e.GetArrayLength() == 1 && e[0].ValueKind == JsonValueKind.True {
            return true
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
        visited HashSet[string]
    ) {
        let baseEff = EffectiveNodeStability(baseNode, inheritedStability)
        let candExplicitXStab = Text(candNode, "x-stability")
        if baseEff == "stable" && candExplicitXStab == "experimental" {
            Report(
                "stability-lowered",
                file,
                "$path/x-stability",
                "stable",
                true,
                "Surface at '$path' lowered x-stability from 'stable' to 'experimental'."
            )
        }

        // If both sides are pure local definition references to the exact same surviving definition,
        // the definition itself is already diffed under definitions/ — avoid duplicate reports.
        if TryGetPureLocalDefinitionRef(baseNode, out let baseRef) &&
           TryGetPureLocalDefinitionRef(candNode, out let candRef) &&
           baseRef == candRef &&
           ApiShape.Resolve(candRoot, candRef) != nil {
            return
        }

        let baseResolved = ResolveSchemaSafe(baseRoot, baseNode)
        let candResolved = ResolveSchemaSafe(candRoot, candNode)
        let effStability = EffectiveNodeStability(baseResolved, baseEff)
        if effStability == "stable" && Text(candResolved, "x-stability") == "experimental" && candExplicitXStab != "experimental" {
            Report(
                "stability-lowered",
                file,
                "$path/x-stability",
                "stable",
                true,
                "Surface at '$path' lowered x-stability from 'stable' to 'experimental'."
            )
        }

        let pairKey = "${Text(baseNode, "$$ref")}|${Text(candNode, "$$ref")}|$path"
        if (Text(baseNode, "$$ref") != "" || Text(candNode, "$$ref") != "") && !visited.Add(pairKey) {
            return
        }

        let forceNonWaivable = mode == DiffMode.PersistedEvent

        // Handle boolean schemas.
        if SchemaRules.IsBoolean(baseResolved) || SchemaRules.IsBoolean(candResolved) {
            let baseBool = baseResolved.ValueKind == JsonValueKind.True
            let candBool = candResolved.ValueKind == JsonValueKind.True
            if SchemaRules.IsBoolean(baseResolved) && SchemaRules.IsBoolean(candResolved) {
                if baseBool && !candBool {
                    Report("type-changed", file, path, effStability, forceNonWaivable, "Schema tightened from true to false.")
                } else if !baseBool && candBool && mode == DiffMode.PersistedEvent {
                    Report("persisted-field-widened", file, path, effStability, true, "Persisted schema widened from false to true.")
                }
                return
            }
            if baseResolved.ValueKind == JsonValueKind.False {
                if mode == DiffMode.PersistedEvent {
                    Report("persisted-field-widened", file, path, effStability, true, "Persisted schema widened from false.")
                }
                return
            }
            if candResolved.ValueKind == JsonValueKind.False {
                Report("type-changed", file, path, effStability, forceNonWaivable, "Schema tightened to false.")
                return
            }
        }

        // Check x-type / x-money changes.
        let baseXType = Text(baseResolved, "x-type")
        let candXType = Text(candResolved, "x-type")
        if (baseXType != "" || candXType != "") && baseXType != candXType {
            let kind = if mode == DiffMode.PersistedEvent { "persisted-field-widened" } else { "type-changed" }
            Report(kind, file, path, effStability, forceNonWaivable, "Wire type annotation x-type changed from '$baseXType' to '$candXType'.")
            return
        }
        if BoolFlag(baseResolved, "x-money") != BoolFlag(candResolved, "x-money") {
            let kind = if mode == DiffMode.PersistedEvent { "persisted-field-widened" } else { "type-changed" }
            Report(kind, file, path, effStability, forceNonWaivable, "Money annotation x-money changed.")
            return
        }

        // Normalize nullable wrappers ({ anyOf/oneOf: [T, {type: "null"}] } vs { type: [T, "null"] }).
        let (baseInner, baseNullable) = UnwrapNullable(baseRoot, baseResolved)
        let (candInner, candNullable) = UnwrapNullable(candRoot, candResolved)
        if baseNullable != candNullable {
            if !baseNullable && candNullable && mode == DiffMode.PersistedEvent {
                Report("persisted-field-widened", file, path, effStability, true, "Persisted field was widened to accept null.")
            } else {
                Report("type-changed", file, path, effStability, forceNonWaivable, "Nullability changed (base nullable=$baseNullable, candidate nullable=$candNullable).")
            }
            return
        }

        // Check union (oneOf / anyOf) changes.
        let (baseUnionKey, baseBranches) = GetUnionBranches(baseInner)
        let (candUnionKey, candBranches) = GetUnionBranches(candInner)
        if baseBranches != nil || candBranches != nil {
            let handled = DiffUnions(
                baseRoot, baseInner, baseUnionKey, baseBranches,
                candRoot, candInner, candUnionKey, candBranches,
                file, path, effStability, mode, visited
            )
            if handled {
                return
            }
        }

        // Check effective JSON Schema type set.
        let baseTypes = GetEffectiveTypeSet(baseInner, baseNullable)
        let candTypes = GetEffectiveTypeSet(candInner, candNullable)
        if !SetEquals(baseTypes, candTypes) {
            if mode == DiffMode.PersistedEvent && IsPersistedTypeWidened(baseTypes, candTypes) {
                Report(
                    "persisted-field-widened",
                    file,
                    path,
                    effStability,
                    true,
                    "Persisted field type widened from ${FormatTypeSet(baseTypes)} to ${FormatTypeSet(candTypes)}."
                )
            } else {
                Report(
                    "type-changed",
                    file,
                    path,
                    effStability,
                    forceNonWaivable,
                    "Field type changed from ${FormatTypeSet(baseTypes)} to ${FormatTypeSet(candTypes)}."
                )
            }
            return
        }

        // Check const / enum / x-extensible-enum.
        DiffEnums(baseInner, candInner, file, path, effStability, mode)

        // Check pattern.
        let basePattern = Text(baseInner, "pattern")
        let candPattern = Text(candInner, "pattern")
        if candPattern != "" && candPattern != basePattern {
            Report(
                "pattern-tightened",
                file,
                "$path/pattern",
                effStability,
                forceNonWaivable,
                "Pattern constraint changed from '$basePattern' to '$candPattern'."
            )
        } else if basePattern != "" && candPattern == "" && mode == DiffMode.PersistedEvent {
            Report(
                "persisted-field-widened",
                file,
                "$path/pattern",
                effStability,
                true,
                "Persisted field removed pattern constraint '$basePattern'."
            )
        }

        // Check object shape (properties, required, additionalProperties).
        if IsObjectLike(baseInner) || IsObjectLike(candInner) {
            DiffObject(baseRoot, baseInner, candRoot, candInner, file, path, effStability, mode, visited)
        }

        // Check array / tuple shape (items, prefixItems, additionalItems, minItems).
        if IsArrayLike(baseInner) || IsArrayLike(candInner) {
            DiffArray(baseRoot, baseInner, candRoot, candInner, file, path, effStability, mode, visited)
        }
    }

    private func DiffUnions(
        baseRoot JsonElement,
        baseInner JsonElement,
        baseKey string,
        baseBranches List[JsonElement]?,
        candRoot JsonElement,
        candInner JsonElement,
        candKey string,
        candBranches List[JsonElement]?,
        file string,
        path string,
        effStability string,
        mode DiffMode,
        visited HashSet[string]
    ) bool {
        let forceNonWaivable = mode == DiffMode.PersistedEvent
        if let bb = baseBranches, let cb = candBranches {
            // Check if discriminated by 'kind' or 'type'.
            let discProp = DetectDiscriminatorProperty(baseRoot, bb)
            if discProp != "" {
                let baseMap = Dictionary[string, JsonElement](StringComparer.Ordinal)
                for branch in bb {
                    let tag = Discriminator(baseRoot, branch, discProp)
                    if tag != "" {
                        baseMap[tag] = branch
                    }
                }
                let candMap = Dictionary[string, JsonElement](StringComparer.Ordinal)
                for branch in cb {
                    let tag = Discriminator(candRoot, branch, discProp)
                    if tag != "" {
                        candMap[tag] = branch
                    }
                }
                for tag, bBranch in baseMap {
                    if !candMap.TryGetValue(tag, out let cBranch) {
                        let branchStab = EffectiveNodeStability(bBranch, effStability)
                        Report(
                            "union-narrowed",
                            file,
                            "$path/$baseKey/$tag",
                            branchStab,
                            forceNonWaivable,
                            "Discriminated union member '$discProp=$tag' was removed."
                        )
                    } else {
                        DiffSchemaNode(baseRoot, bBranch, candRoot, cBranch, file, "$path/$candKey/$tag", effStability, mode, visited)
                    }
                }
                // Adding a new discriminated union branch is additive in both API and persisted events (03 §10.7 rule 1).
                return true
            }

            // Non-discriminated union: match branches by structural signature.
            let matchedCand = HashSet[int32]()
            for i in 0 ... bb.Count {
                let bBranch = bb[i]
                let matchIdx = FindMatchingBranch(baseRoot, bBranch, candRoot, cb, matchedCand)
                if matchIdx < 0 {
                    let branchStab = EffectiveNodeStability(bBranch, effStability)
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
                    DiffSchemaNode(baseRoot, bBranch, candRoot, cb[matchIdx], file, "$path/$candKey/$matchIdx", effStability, mode, visited)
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
            return true
        }

        if let bb = baseBranches {
            // Base was a union; candidate collapsed it to a single schema.
            let matchIdx = FindMatchingBranch(candRoot, candInner, baseRoot, bb, HashSet[int32]())
            if matchIdx >= 0 && bb.Count > 1 {
                Report("union-narrowed", file, "$path/$baseKey", effStability, forceNonWaivable, "Union was narrowed to a single branch.")
            } else {
                Report("type-changed", file, path, effStability, forceNonWaivable, "Union was replaced by an incompatible schema.")
            }
            return true
        }

        if let cb = candBranches {
            // Base was NOT a union; candidate turned it into a union.
            let baseTypes = GetEffectiveTypeSet(baseInner, false)
            if baseTypes.Count == 0 && !IsObjectLike(baseInner) && !IsArrayLike(baseInner) {
                Report("type-changed", file, path, effStability, forceNonWaivable, "Unconstrained schema was restricted to a union.")
            } else if mode == DiffMode.PersistedEvent {
                Report("persisted-field-widened", file, "$path/$candKey", effStability, true, "Persisted field was widened to a union.")
            } else {
                Report("type-changed", file, path, effStability, false, "Schema type changed to a union.")
            }
            return true
        }

        return false
    }

    private func DiffEnums(
        baseSchema JsonElement,
        candSchema JsonElement,
        file string,
        path string,
        effStability string,
        mode DiffMode
    ) {
        let forceNonWaivable = mode == DiffMode.PersistedEvent
        let baseClosed = GetClosedEnumTokens(baseSchema)
        let candClosed = GetClosedEnumTokens(candSchema)
        let baseExt = GetExtensibleEnumValues(baseSchema)
        let candExt = GetExtensibleEnumValues(candSchema)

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

    private func DiffObject(
        baseRoot JsonElement,
        baseSchema JsonElement,
        candRoot JsonElement,
        candSchema JsonElement,
        file string,
        path string,
        effStability string,
        mode DiffMode,
        visited HashSet[string]
    ) {
        let baseShape = FlattenedObjectShape(baseRoot, baseSchema)
        let candShape = FlattenedObjectShape(candRoot, candSchema)
        let forceNonWaivable = mode == DiffMode.PersistedEvent

        // Check additionalProperties tightening.
        let baseAddKind = ClassifyAdditionalProperties(baseShape)
        let candAddKind = ClassifyAdditionalProperties(candShape)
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
        } else if baseAddKind == "typed" && candAddKind == "typed" {
            DiffSchemaNode(
                baseRoot,
                baseShape.Additional,
                candRoot,
                candShape.Additional,
                file,
                "$path/additionalProperties",
                effStability,
                mode,
                visited
            )
        }

        if mode == DiffMode.PersistedEvent {
            DiffPersistedObjectFields(baseRoot, baseShape, candRoot, candShape, file, path, effStability, visited)
            return
        }

        // API mode object properties and required fields.
        for propName, baseProp in baseShape.Fields {
            let srcRef = baseShape.FieldSources.GetValueOrDefault(propName, "")
            if srcRef != "" && candShape.DirectRefs.Contains(srcRef) && ApiShape.Resolve(candRoot, srcRef) != nil {
                // Contributed by an unchanged local definition $ref; already checked in definitions/.
                if !candShape.Fields.ContainsKey(propName) || candShape.FieldSources.GetValueOrDefault(propName, "") == srcRef {
                    continue
                }
            }
            let propPath = "$path/properties/$propName"
            let propStab = EffectiveNodeStability(baseProp, effStability)
            if !candShape.Fields.TryGetValue(propName, out let candProp) {
                Report("field-removed", file, propPath, propStab, false, "Field '$propName' was removed.")
                continue
            }
            if !baseShape.Required.Contains(propName) && candShape.Required.Contains(propName) {
                Report("field-made-required", file, propPath, effStability, false, "Optional field '$propName' was made required.")
            }
            DiffSchemaNode(baseRoot, baseProp, candRoot, candProp, file, propPath, effStability, mode, visited)
        }

        for reqName in candShape.Required {
            if baseShape.Required.Contains(reqName) || baseShape.Fields.ContainsKey(reqName) {
                continue
            }
            let srcRef = candShape.RequiredSources.GetValueOrDefault(reqName, "")
            if srcRef != "" && baseShape.DirectRefs.Contains(srcRef) && ApiShape.Resolve(candRoot, srcRef) != nil {
                continue
            }
            Report("required-field-added", file, "$path/properties/$reqName", effStability, false, "New required field '$reqName' was added.")
        }
    }

    private func DiffPersistedObjectFields(
        baseRoot JsonElement,
        baseShape FlattenedObjectShape,
        candRoot JsonElement,
        candShape FlattenedObjectShape,
        file string,
        path string,
        effStability string,
        visited HashSet[string]
    ) {
        let addedPropNames = candShape.Fields.Keys.Where(k -> !baseShape.Fields.ContainsKey(k)).ToArray()
        var dualWriteDeprecatedCount = 0

        for propName, baseProp in baseShape.Fields {
            let srcRef = baseShape.FieldSources.GetValueOrDefault(propName, "")
            if srcRef != "" && candShape.DirectRefs.Contains(srcRef) && ApiShape.Resolve(candRoot, srcRef) != nil {
                if !candShape.Fields.ContainsKey(propName) || candShape.FieldSources.GetValueOrDefault(propName, "") == srcRef {
                    continue
                }
            }
            let propPath = "$path/properties/$propName"
            let wasRequired = baseShape.Required.Contains(propName)
            let propStab = EffectiveNodeStability(baseProp, effStability)

            if !candShape.Fields.TryGetValue(propName, out let candProp) {
                if wasRequired {
                    Report(
                        "required-persisted-field-removed",
                        file,
                        propPath,
                        propStab,
                        true,
                        "Required persisted field '$propName' was removed."
                    )
                } else {
                    Report("field-removed", file, propPath, propStab, false, "Optional persisted field '$propName' was removed.")
                }
                continue
            }

            let isRequiredNow = candShape.Required.Contains(propName)
            let wasDeprecated = BoolFlag(baseProp, "deprecated")
            let isDeprecatedNow = BoolFlag(candProp, "deprecated")

            if wasRequired && !isRequiredNow {
                if !isDeprecatedNow {
                    Report(
                        "required-persisted-field-removed",
                        file,
                        propPath,
                        propStab,
                        true,
                        "Required persisted field '$propName' became optional without 'deprecated: true' (dual-write rename required)."
                    )
                } else if addedPropNames.Length == 0 {
                    Report(
                        "required-persisted-field-removed",
                        file,
                        propPath,
                        propStab,
                        true,
                        "Required persisted field '$propName' became optional without a dual-write replacement field."
                    )
                } else {
                    dualWriteDeprecatedCount++
                }
            } else if wasRequired && isRequiredNow && !wasDeprecated && isDeprecatedNow {
                Report(
                    "required-persisted-field-removed",
                    file,
                    propPath,
                    propStab,
                    true,
                    "Deprecated persisted field '$propName' is still required; dual-write rename requires making the old field optional."
                )
            } else if !wasRequired && isRequiredNow {
                Report(
                    "field-made-required",
                    file,
                    propPath,
                    effStability,
                    true,
                    "Optional persisted field '$propName' was made required."
                )
            }

            DiffSchemaNode(baseRoot, baseProp, candRoot, candProp, file, propPath, effStability, DiffMode.PersistedEvent, visited)
        }

        let newRequired = candShape.Required
            .Where(r -> !baseShape.Required.Contains(r) && !baseShape.Fields.ContainsKey(r))
            .Where(r -> {
                let srcRef = candShape.RequiredSources.GetValueOrDefault(r, "")
                return !(srcRef != "" && baseShape.DirectRefs.Contains(srcRef) && ApiShape.Resolve(candRoot, srcRef) != nil)
            })
            .OrderBy(r -> r, StringComparer.Ordinal)
            .ToArray()

        if newRequired.Length > dualWriteDeprecatedCount {
            for i in dualWriteDeprecatedCount ... newRequired.Length {
                let reqName = newRequired[i]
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
    }

    private func DiffArray(
        baseRoot JsonElement,
        baseSchema JsonElement,
        candRoot JsonElement,
        candSchema JsonElement,
        file string,
        path string,
        effStability string,
        mode DiffMode,
        visited HashSet[string]
    ) {
        let baseTuple = GetTupleItems(baseSchema)
        let candTuple = GetTupleItems(candSchema)
        let forceNonWaivable = mode == DiffMode.PersistedEvent

        if let bt = baseTuple {
            if candTuple == nil {
                if mode == DiffMode.PersistedEvent {
                    Report("persisted-tuple-item-removed", file, "$path/items", effStability, true, "Persisted tuple items were removed.")
                } else {
                    Report("type-changed", file, "$path/items", effStability, false, "Tuple items schema was removed.")
                }
                return
            }
            let ct = candTuple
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
                if mode == DiffMode.PersistedEvent && ct.Count > bt.Count && Field(baseSchema, "additionalItems").ValueKind == JsonValueKind.False {
                    Report(
                        "persisted-field-widened",
                        file,
                        "$path/items",
                        effStability,
                        true,
                        "Persisted fixed tuple added item(s) while base had additionalItems: false."
                    )
                }
                if mode == DiffMode.PersistedEvent && TryGetInt(baseSchema, "minItems", out let baseMin) && baseMin > 0 {
                    if !TryGetInt(candSchema, "minItems", out let candMin) || candMin < baseMin {
                        Report(
                            "persisted-tuple-item-removed",
                            file,
                            "$path/minItems",
                            effStability,
                            true,
                            "Persisted tuple minItems was reduced below $baseMin."
                        )
                    }
                }
            }
            let shared = Math.Min(bt.Count, ct.Count)
            for i in 0 ... shared {
                DiffSchemaNode(baseRoot, bt[i], candRoot, ct[i], file, "$path/items/$i", effStability, mode, visited)
            }
            return
        }

        if candTuple != nil {
            Report("type-changed", file, "$path/items", effStability, forceNonWaivable, "Homogeneous array changed to tuple items.")
            return
        }

        let baseItem = Field(baseSchema, "items")
        let candItem = Field(candSchema, "items")
        if baseItem.ValueKind == JsonValueKind.Object && candItem.ValueKind == JsonValueKind.Object {
            DiffSchemaNode(baseRoot, baseItem, candRoot, candItem, file, "$path/items", effStability, mode, visited)
        } else if baseItem.ValueKind == JsonValueKind.Object && candItem.ValueKind == JsonValueKind.Undefined && mode == DiffMode.PersistedEvent {
            Report("persisted-field-widened", file, "$path/items", effStability, true, "Persisted array removed item schema constraint.")
        } else if baseItem.ValueKind == JsonValueKind.Undefined && candItem.ValueKind == JsonValueKind.Object {
            Report("type-changed", file, "$path/items", effStability, forceNonWaivable, "Array added item schema constraint.")
        }
    }

    private func ResolveSchemaSafe(root JsonElement, node JsonElement) JsonElement {
        var current = node
        let seen = HashSet[string](StringComparer.Ordinal)
        while current.ValueKind == JsonValueKind.Object && Text(current, "$$ref") != "" {
            let pointer = Text(current, "$$ref")
            if !seen.Add(pointer) {
                break
            }
            if let target = ApiShape.Resolve(root, pointer) {
                current = target
            } else {
                break
            }
        }
        return current
    }

    private func TryGetPureLocalDefinitionRef(node JsonElement, out pointer string) bool {
        pointer = ""
        if node.ValueKind != JsonValueKind.Object {
            return false
        }
        let raw = Text(node, "$$ref")
        if !IsLocalDefinitionPointer(raw) {
            return false
        }
        for entry in node.EnumerateObject() {
            let k = entry.Name
            if k != "$$ref" && k != "description" && k != "title" && k != "deprecated" &&
               k != "x-stability" && k != "x-feature" && k != "x-secret" && k != "$$comment" {
                return false
            }
        }
        pointer = raw
        return true
    }

    private func UnwrapNullable(root JsonElement, schema JsonElement) (JsonElement, bool) {
        if schema.ValueKind != JsonValueKind.Object {
            return (schema, false)
        }
        let typeProp = Field(schema, "type")
        if typeProp.ValueKind == JsonValueKind.Array {
            var hasNull = false
            var hasNonNull = false
            for item in typeProp.EnumerateArray() {
                if item.ValueKind == JsonValueKind.String {
                    if item.GetString() == "null" {
                        hasNull = true
                    } else {
                        hasNonNull = true
                    }
                }
            }
            if hasNull && hasNonNull {
                return (schema, true)
            }
        }
        for keyword in []string{"oneOf", "anyOf"} {
            let branches = Field(schema, keyword)
            if branches.ValueKind == JsonValueKind.Array && branches.GetArrayLength() == 2 {
                let b0 = ResolveSchemaSafe(root, branches[0])
                let b1 = ResolveSchemaSafe(root, branches[1])
                if IsNullOnlySchema(b0) && !IsNullOnlySchema(b1) {
                    return (b1, true)
                }
                if IsNullOnlySchema(b1) && !IsNullOnlySchema(b0) {
                    return (b0, true)
                }
            }
        }
        return (schema, false)
    }

    private func IsNullOnlySchema(schema JsonElement) bool {
        return schema.ValueKind == JsonValueKind.Object && Text(schema, "type") == "null"
    }

    private func GetUnionBranches(schema JsonElement) (string, List[JsonElement]?) {
        if schema.ValueKind != JsonValueKind.Object {
            return ("", nil)
        }
        for keyword in []string{"oneOf", "anyOf"} {
            let arr = Field(schema, keyword)
            if arr.ValueKind == JsonValueKind.Array && arr.GetArrayLength() > 0 {
                let list = List[JsonElement]()
                for item in arr.EnumerateArray() {
                    list.Add(item)
                }
                return (keyword, list)
            }
        }
        return ("", nil)
    }

    private func DetectDiscriminatorProperty(root JsonElement, branches List[JsonElement]) string {
        for candidate in []string{"kind", "type"} {
            var allHave = true
            let seen = HashSet[string](StringComparer.Ordinal)
            for branch in branches {
                let tag = Discriminator(root, branch, candidate)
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

    private func FindMatchingBranch(
        sourceRoot JsonElement,
        sourceBranch JsonElement,
        targetRoot JsonElement,
        targetBranches List[JsonElement],
        alreadyMatched HashSet[int32]
    ) int32 {
        let srcSig = BranchSignature(sourceRoot, sourceBranch)
        for i in 0 ... targetBranches.Count {
            if alreadyMatched.Contains(i) {
                continue
            }
            if BranchSignature(targetRoot, targetBranches[i]) == srcSig {
                return i
            }
        }
        // Fallback: match by effective primary type set if exact signature differs (e.g., object with modified field).
        let srcTypes = GetEffectiveTypeSet(ResolveSchemaSafe(sourceRoot, sourceBranch), false)
        if srcTypes.Count > 0 {
            for i in 0 ... targetBranches.Count {
                if alreadyMatched.Contains(i) {
                    continue
                }
                let tgtTypes = GetEffectiveTypeSet(ResolveSchemaSafe(targetRoot, targetBranches[i]), false)
                if SetEquals(srcTypes, tgtTypes) {
                    return i
                }
            }
        }
        return -1
    }

    private func BranchSignature(root JsonElement, branch JsonElement) string {
        let pointer = Text(branch, "$$ref")
        if pointer != "" {
            return "ref:$pointer"
        }
        let resolved = ResolveSchemaSafe(root, branch)
        if resolved.ValueKind == JsonValueKind.Object && resolved.TryGetProperty("const", out let c) {
            return "const:${CanonicalToken(c)}"
        }
        let types = GetEffectiveTypeSet(resolved, false)
        if types.Count > 0 {
            return "type:${string.Join("|", types.OrderBy(t -> t, StringComparer.Ordinal))}"
        }
        return "raw:${CanonicalToken(resolved)}"
    }

    private func GetEffectiveTypeSet(schema JsonElement, stripNull bool) HashSet[string] {
        let set = HashSet[string](StringComparer.Ordinal)
        if schema.ValueKind != JsonValueKind.Object {
            return set
        }
        let typeProp = Field(schema, "type")
        if typeProp.ValueKind == JsonValueKind.String {
            let t = typeProp.GetString()!!
            if !stripNull || t != "null" {
                let _ = set.Add(t)
            }
            return set
        }
        if typeProp.ValueKind == JsonValueKind.Array {
            for item in typeProp.EnumerateArray() {
                if item.ValueKind == JsonValueKind.String {
                    let t = item.GetString()!!
                    if !stripNull || t != "null" {
                        let _ = set.Add(t)
                    }
                }
            }
            return set
        }
        if schema.TryGetProperty("const", out let c) {
            let t = JsonValueTypeName(c)
            if !stripNull || t != "null" {
                let _ = set.Add(t)
            }
            return set
        }
        if schema.TryGetProperty("enum", out let e) && e.ValueKind == JsonValueKind.Array && e.GetArrayLength() > 0 {
            for item in e.EnumerateArray() {
                let t = JsonValueTypeName(item)
                if !stripNull || t != "null" {
                    let _ = set.Add(t)
                }
            }
            return set
        }
        if Field(schema, "x-extensible-enum").ValueKind == JsonValueKind.Array || Text(schema, "pattern") != "" {
            let _ = set.Add("string")
            return set
        }
        if IsObjectLike(schema) {
            let _ = set.Add("object")
            return set
        }
        if IsArrayLike(schema) {
            let _ = set.Add("array")
            return set
        }
        return set
    }

    private func IsPersistedTypeWidened(baseTypes HashSet[string], candTypes HashSet[string]) bool {
        // Empty set represents unconstrained 'any'.
        if baseTypes.Count == 0 {
            return false
        }
        if candTypes.Count == 0 {
            return true
        }
        for ct in candTypes {
            if !baseTypes.Contains(ct) {
                // Any newly accepted JSON type (including integer -> number, or string -> integer)
                // can produce records older readers reject.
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

    private func GetClosedEnumTokens(schema JsonElement) HashSet[string]? {
        if schema.ValueKind != JsonValueKind.Object {
            return nil
        }
        if schema.TryGetProperty("enum", out let e) && e.ValueKind == JsonValueKind.Array {
            let set = HashSet[string](StringComparer.Ordinal)
            for item in e.EnumerateArray() {
                let _ = set.Add(CanonicalToken(item))
            }
            return set
        }
        if schema.TryGetProperty("const", out let c) {
            let set = HashSet[string](StringComparer.Ordinal)
            let _ = set.Add(CanonicalToken(c))
            return set
        }
        return nil
    }

    private func GetExtensibleEnumValues(schema JsonElement) HashSet[string]? {
        if schema.ValueKind != JsonValueKind.Object {
            return nil
        }
        let ext = Field(schema, "x-extensible-enum")
        if ext.ValueKind != JsonValueKind.Array {
            return nil
        }
        let set = HashSet[string](StringComparer.Ordinal)
        for item in ext.EnumerateArray() {
            if item.ValueKind == JsonValueKind.String {
                let _ = set.Add(item.GetString()!!)
            }
        }
        return set
    }

    private func ClassifyAdditionalProperties(shape FlattenedObjectShape) string {
        if !shape.HasAdditional || shape.Additional.ValueKind == JsonValueKind.True {
            return "open"
        }
        if shape.Additional.ValueKind == JsonValueKind.False {
            return "closed"
        }
        if shape.Additional.ValueKind == JsonValueKind.Object && shape.Additional.GetPropertyCount() == 0 {
            return "open"
        }
        return "typed"
    }

    private func GetTupleItems(schema JsonElement) List[JsonElement]? {
        if schema.ValueKind != JsonValueKind.Object {
            return nil
        }
        for key in []string{"items", "prefixItems"} {
            let val = Field(schema, key)
            if val.ValueKind == JsonValueKind.Array {
                let list = List[JsonElement]()
                for item in val.EnumerateArray() {
                    list.Add(item)
                }
                return list
            }
        }
        return nil
    }

    private func IsObjectLike(schema JsonElement) bool {
        if schema.ValueKind != JsonValueKind.Object {
            return false
        }
        return HasProperty(schema, "properties") || HasProperty(schema, "required") ||
               HasProperty(schema, "additionalProperties") || HasProperty(schema, "allOf") ||
               TypeIncludes(schema, "object")
    }

    private func IsArrayLike(schema JsonElement) bool {
        if schema.ValueKind != JsonValueKind.Object {
            return false
        }
        return HasProperty(schema, "items") || HasProperty(schema, "prefixItems") || TypeIncludes(schema, "array")
    }

    private func TypeIncludes(schema JsonElement, target string) bool {
        let t = Field(schema, "type")
        if t.ValueKind == JsonValueKind.String {
            return t.GetString() == target
        }
        if t.ValueKind == JsonValueKind.Array {
            for item in t.EnumerateArray() {
                if item.ValueKind == JsonValueKind.String && item.GetString() == target {
                    return true
                }
            }
        }
        return false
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

    private func BoolFlag(node JsonElement, name string) bool {
        return node.ValueKind == JsonValueKind.Object && node.TryGetProperty(name, out let val) && val.ValueKind == JsonValueKind.True
    }

    private func TryGetInt(node JsonElement, name string, out value int32) bool {
        value = 0
        if node.ValueKind == JsonValueKind.Object && node.TryGetProperty(name, out let elem) && elem.ValueKind == JsonValueKind.Number {
            return elem.TryGetInt32(out value)
        }
        return false
    }

    private func JsonValueTypeName(value JsonElement) string {
        return switch value.ValueKind {
            case JsonValueKind.String: "string"
            case JsonValueKind.True or JsonValueKind.False: "boolean"
            case JsonValueKind.Null: "null"
            case JsonValueKind.Object: "object"
            case JsonValueKind.Array: "array"
            case JsonValueKind.Number: if value.TryGetInt64(out _) { "integer" } else { "number" }
            default: "any"
        }
    }

    private func CanonicalToken(value JsonElement) string {
        using let ms = MemoryStream()
        using let writer = Utf8JsonWriter(ms)
        WriteCanonical(writer, value)
        writer.Flush()
        return Encoding.UTF8.GetString(ms.ToArray())
    }

    private func WriteCanonical(writer Utf8JsonWriter, value JsonElement) {
        switch value.ValueKind {
            case JsonValueKind.Object {
                writer.WriteStartObject()
                for entry in value.EnumerateObject().OrderBy(p -> p.Name, StringComparer.Ordinal) {
                    writer.WritePropertyName(entry.Name)
                    WriteCanonical(writer, entry.Value)
                }
                writer.WriteEndObject()
            }
            case JsonValueKind.Array {
                writer.WriteStartArray()
                for item in value.EnumerateArray() {
                    WriteCanonical(writer, item)
                }
                writer.WriteEndArray()
            }
            default {
                value.WriteTo(writer)
            }
        }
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
