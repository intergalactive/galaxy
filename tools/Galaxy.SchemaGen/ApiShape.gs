package Galaxy.Tools.SchemaGen

import System
import System.Collections.Generic
import System.Text.Json

internal enum SessionDeclaration { Missing, Declared, Unresolved, Visiting }

internal class ApiPosition {
    internal let Path string
    internal let Resource string
    internal let Opaque bool
    internal let Children List[(string, JsonElement)] = List[(string, JsonElement)]()

    internal init(path string, resource string, opaque bool = false) {
        Path = path
        Resource = resource
        Opaque = opaque
    }
}

internal class MemberStability {
    internal let HasExperimental bool
    internal let AllExperimental bool
    internal let HasStable bool
    internal let Unresolved bool

    internal init(hasExperimental bool, allExperimental bool, hasStable bool, unresolved bool) {
        HasExperimental = hasExperimental
        AllExperimental = allExperimental
        HasStable = hasStable
        Unresolved = unresolved
    }
}

// Index only the positions visited by the schema walker. A fragment is relative
// to the resource containing the reference, not necessarily the API document.
internal class ApiReferences {
    internal let ContractProfile bool
    private let positions Dictionary[string, JsonElement] = Dictionary[string, JsonElement](StringComparer.Ordinal)
    private let anchors Dictionary[(string, string), JsonElement] = Dictionary[(string, string), JsonElement]()
    private let schemas Dictionary[JsonElement, ApiPosition] = Dictionary[JsonElement, ApiPosition]()
    private let booleanSchemas HashSet[JsonElement] = HashSet[JsonElement]()
    private let eventDependencies HashSet[JsonElement] = HashSet[JsonElement]()
    private let sharedDefinitions HashSet[JsonElement] = HashSet[JsonElement]()
    internal let ContractRoots List[(JsonElement, string)] = List[(JsonElement, string)]()

    internal init(contractProfile bool = false) {
        ContractProfile = contractProfile
    }

    shared {
        internal func IsLocalReference(text string) bool -> text.Length == 0 || text.StartsWith('#')
    }

    internal func Register(node JsonElement, path string, parent ApiPosition, errors List[string]) ApiPosition {
        positions[path] = node
        let nested = !ContractProfile && node.ValueKind == JsonValueKind.Object && node.TryGetProperty("$$id", out _)
        let resource = if nested { path } else { parent.Resource }
        let position = ApiPosition(path, resource, parent.Opaque || IsRawJson(node))
        if node.ValueKind == JsonValueKind.Object {
            schemas[node] = position
            parent.Children.Add((path.Substring(parent.Path.Length), node))
            if !ContractProfile && node.TryGetProperty("$$anchor", out let anchor) && anchor.ValueKind == JsonValueKind.String &&
               !anchors.TryAdd((resource, anchor.GetString()!!), node) {
                errors.Add("SG003 $path/$$anchor: duplicate anchor in this schema resource.")
            }
        } else if SchemaRules.IsBoolean(node) {
            let _ = booleanSchemas.Add(node)
        }
        return position
    }

    internal func CheckContractTargets(errors List[string]) {
        for entry in schemas {
            let reference = Field(entry.Key, "$$ref")
            if reference.ValueKind != JsonValueKind.String || !UriReference.IsValid(reference.GetString()!!) {
                continue
            }
            let text = reference.GetString()!!
            let location = "${entry.Value.Path}/$$ref"
            if let target = ContractTargetPath(entry.Value.Resource, text) {
                if !positions.TryGetValue(target, out let resolved) {
                    errors.Add("SG023 $location: unresolved contract schema reference '$text'.")
                } else if !entry.Value.Opaque && !IsLocalReference(text) {
                    let _ = sharedDefinitions.Add(resolved)
                    if entry.Value.Resource == "session-events.schema.json#" {
                        AddEventDependency(resolved)
                    }
                }
            } else {
                errors.Add("SG026 $location: expected a top-level definitions pointer with valid UTF-8 percent escapes in this document or another bundled schema (remote.schema.json must remain self-contained).")
            }
        }
    }

    private func AddEventDependency(node JsonElement) {
        if node.ValueKind != JsonValueKind.Object || !eventDependencies.Add(node) || IsRawJson(node) {
            return
        }
        if let target = Resolve(node, Field(node, "$$ref")) {
            AddEventDependency(target)
        }
        for (path, child) in SchemaChildren(node) {
            if !path.StartsWith("/definitions/", StringComparison.Ordinal) &&
               !path.StartsWith("/$$defs/", StringComparison.Ordinal) {
                AddEventDependency(child)
            }
        }
    }

    internal func IsEventDependency(node JsonElement) bool -> eventDependencies.Contains(node)
    internal prop HasEventDependencies bool -> eventDependencies.Count > 0
    internal func IsSharedDefinition(node JsonElement) bool -> sharedDefinitions.Contains(node)

    private func ContractTargetPath(resource string, text string) string? {
        let hash = text.IndexOf('#')
        if hash < 0 { return nil }
        let fragment = text.Substring(hash + 1)
        let prefix = DefinitionPrefix(fragment)
        if prefix == nil { return nil }
        let file = text.Substring(0, hash)
        if file != "" && (!SchemaBundle.IsBundleSchema(file) || !SchemaBundle.IsBundleSchema(resource.TrimEnd('#')) || resource == "$file#") {
            return nil
        }
        guard let token = UriReference.DecodeFragment(fragment.Substring(prefix.Length)) else { return nil }
        let name = token.Replace("~1", "/").Replace("~0", "~")
        if SchemaRules.Escape(name) != token {
            return nil
        }
        let targetResource = if file == "" { resource } else { "$file#" }
        return targetResource + prefix + token
    }

    internal func DefinitionName(node JsonElement) string? {
        if schemas.TryGetValue(node, out let position) {
            let path = position.Path.Substring(position.Resource.Length)
            if let prefix = DefinitionPrefix(path) {
                let token = path.Substring(prefix.Length)
                if !token.Contains('/') {
                    return token.Replace("~1", "/").Replace("~0", "~")
                }
            }
        }
        return nil
    }

    private func DefinitionPrefix(path string) string? {
        if path.StartsWith("/definitions/", StringComparison.Ordinal) { return "/definitions/" }
        if path.StartsWith("/$$defs/", StringComparison.Ordinal) { return "/$$defs/" }
        return nil
    }

    internal func Resolve(node JsonElement, reference JsonElement) JsonElement? {
        if reference.ValueKind != JsonValueKind.String {
            return nil
        }
        let text = reference.GetString()!!
        if !schemas.TryGetValue(node, out let position) {
            return nil
        }
        if ContractProfile || !IsLocalReference(text) {
            if let path = ContractTargetPath(position.Resource, text) {
                if positions.TryGetValue(path, out let contract) {
                    return contract
                }
            }
            return nil
        }
        let resource = position.Resource
        let decoded = if text.Length == 0 { "" } else { UriReference.DecodeFragment(text.Substring(1)) }
        guard let fragment = decoded else { return nil }
        if fragment.StartsWith('/') || fragment.Length == 0 {
            if positions.TryGetValue(resource + fragment, out let target) {
                return target
            }
        } else if anchors.TryGetValue((resource, fragment), out let named) {
            return named
        }
        return nil
    }

    internal func HasRecursiveAnchor(node JsonElement) bool {
        return node.ValueKind == JsonValueKind.Object &&
            node.TryGetProperty("$$recursiveAnchor", out let flag) &&
            flag.ValueKind == JsonValueKind.True
    }

    internal func PathOf(node JsonElement) string -> schemas[node].Path

    internal func SchemaSites() IEnumerable[JsonElement] -> schemas.Keys

    internal func SchemaChildren(node JsonElement) IReadOnlyList[(string, JsonElement)] -> schemas[node].Children

    internal func AddContractRoot(path string) {
        if positions.TryGetValue(path, out let node) {
            ContractRoots.Add((node, path))
        }
    }

    internal func IsSchemaSite(node JsonElement) bool -> schemas.ContainsKey(node) || booleanSchemas.Contains(node)

    internal func LocalTargetsExcept(except HashSet[JsonElement]) HashSet[JsonElement] {
        let targets = HashSet[JsonElement]()
        for site in schemas.Keys {
            if except.Contains(site) { continue }
            for keyword in []string{"$$ref", "$$recursiveRef"} {
                if let target = Resolve(site, Field(site, keyword)) { let _ = targets.Add(target) }
            }
        }
        return targets
    }

    internal func CheckCompatTargets(file string, rootPath string, errors List[string], targets HashSet[JsonElement],
                                     positionalTargets HashSet[JsonElement]) {
        for entry in schemas {
            let path = entry.Value.Path
            let owned = path.StartsWith(rootPath, StringComparison.Ordinal)
            if Field(entry.Key, "$$dynamicRef").ValueKind != JsonValueKind.Undefined {
                if owned {
                    errors.Add("COMPAT $file#${path.Substring(rootPath.Length)}/$$dynamicRef: dynamic references are unsupported.")
                }
            }
            for keyword in []string{"$$ref", "$$recursiveRef"} {
                let reference = Field(entry.Key, keyword)
                if reference.ValueKind != JsonValueKind.String {
                    continue
                }
                let text = reference.GetString()!!
                if let target = Resolve(entry.Key, reference) {
                    let _ = targets.Add(target)
                    if !IsLocalReference(text) || (text.StartsWith('#') && UriReference.DecodeFragment(text.Substring(1))?.StartsWith('/') == true) {
                        let _ = positionalTargets.Add(target)
                    }
                    // A dynamic binding can change when a reusable fragment is reached from another resource.
                    if owned && keyword == "$$recursiveRef" && HasRecursiveAnchor(target) {
                        errors.Add("COMPAT $file#${path.Substring(rootPath.Length)}/$keyword: dynamic recursive references cannot establish compatibility.")
                    }
                } else if owned {
                    let location = "$file#${path.Substring(rootPath.Length)}/$keyword"
                    if !IsLocalReference(text) && ContractTargetPath(rootPath, text) == nil {
                        errors.Add("COMPAT $location: external references are unsupported.")
                    } else {
                        errors.Add("COMPAT $location: unresolved scoped schema reference '$text'.")
                    }
                }
            }
        }
    }

    internal func SameResource(first JsonElement, second JsonElement) bool {
        return schemas.TryGetValue(first, out let left) && schemas.TryGetValue(second, out let right) &&
            left.Resource == right.Resource
    }

    internal func AnchorPath(anchor JsonElement?) string {
        if let node = anchor {
            return PathOf(node)
        }
        return ""
    }

    internal func UpdateDynamicAnchor(node JsonElement, currentAnchor JsonElement?) JsonElement? {
        if currentAnchor != nil {
            return currentAnchor
        }
        if node.ValueKind != JsonValueKind.Object || !schemas.TryGetValue(node, out let position) {
            return nil
        }
        if positions.TryGetValue(position.Resource, out let resourceRoot) && HasRecursiveAnchor(resourceRoot) {
            return resourceRoot
        }
        return nil
    }

    internal func ResolveRecursive(node JsonElement, reference JsonElement, dynamicAnchor JsonElement?) JsonElement? {
        if reference.ValueKind != JsonValueKind.String {
            return nil
        }
        let text = reference.GetString()!!
        if let initial = Resolve(node, reference) {
            if !HasRecursiveAnchor(initial) {
                return initial
            }
            if (text != "#" && text != "") || !schemas.TryGetValue(initial, out let position) || position.Path != position.Resource {
                return nil
            }
            if let active = dynamicAnchor {
                return active
            }
            return initial
        }
        return nil
    }

    // Follow references for SG023 without validating the same authored keywords twice.
    internal func CheckExperimental(node JsonElement, path string, errors List[string]) {
        CheckExperimental(node, path, errors, nil, HashSet[(string, string)](), HashSet[string](StringComparer.Ordinal))
    }

    private func CheckExperimental(
        node JsonElement,
        path string,
        errors List[string],
        dynamicAnchor JsonElement?,
        seen HashSet[(string, string)],
        reported HashSet[string]
    ) {
        if node.ValueKind != JsonValueKind.Object {
            return
        }
        let anchor = UpdateDynamicAnchor(node, dynamicAnchor)
        let nodePath = PathOf(node)
        if !seen.Add((nodePath, AnchorPath(anchor))) {
            return
        }
        for keyword in []string{"$$ref", "$$recursiveRef"} {
            if !node.TryGetProperty(keyword, out let reference) {
                continue
            }
            let target = if keyword == "$$recursiveRef" {
                ResolveRecursive(node, reference, anchor)
            } else {
                Resolve(node, reference)
            }
            if let resolved = target {
                CheckExperimental(resolved, "$path -> ${reference.GetString()}", errors, anchor, seen, reported)
            }
        }
        if node.TryGetProperty("x-stability", out let marker) && marker.ValueKind == JsonValueKind.String &&
           marker.GetString() == "stable" && reported.Add("$nodePath/x-stability") {
            errors.Add("SG023 $path/x-stability: experimental leaves cannot declare stable members.")
        }
        let conditional = HasApplicableConditional(node)
        for (suffix, child) in schemas[node].Children {
            if !conditional && (suffix is "/if" or "/then" or "/else") {
                continue
            }
            CheckExperimental(child, path + suffix, errors, anchor, seen, reported)
        }
    }
}

// Inspect the object composed by a params or result schema. Nested property schemas
// describe a different object and cannot supply an enclosing sessionId.
internal class ApiShape {
    private let api ApiReferences
    private let errors List[string]
    private let method string
    private let stableMembers HashSet[string]?
    private let opaqueRaw bool
    private let references Dictionary[(string, string), SessionDeclaration] = Dictionary[(string, string), SessionDeclaration]()

    internal init(api ApiReferences, errors List[string], method string, stableMembers HashSet[string]?, opaqueRaw bool = false) {
        this.api = api
        this.errors = errors
        this.method = method
        this.stableMembers = stableMembers
        this.opaqueRaw = opaqueRaw
    }

    internal func Check(schema JsonElement, path string, sessionScoped bool) {
        let declaration = Inspect(schema, path, nil)
        if sessionScoped && declaration != SessionDeclaration.Declared {
            errors.Add("SG011 $path/properties: params must resolve and declare 'sessionId' in every alternative.")
        }
    }

    internal func HasExperimentalMember(schema JsonElement, dynamicAnchor JsonElement?) bool {
        return InspectMember(
            schema, "", dynamicAnchor, Dictionary[(string, string), MemberStability?]()
        ).HasExperimental
    }

    private func Inspect(schema JsonElement, path string, dynamicAnchor JsonElement?) SessionDeclaration {
        if schema.ValueKind != JsonValueKind.Object {
            return SessionDeclaration.Missing
        }
        let anchor = api.UpdateDynamicAnchor(schema, dynamicAnchor)
        let key = (api.PathOf(schema), api.AnchorPath(anchor))
        if references.TryGetValue(key, out let existing) {
            if existing == SessionDeclaration.Visiting {
                if stableMembers != nil {
                    errors.Add("SG023 $path: cyclic reference prevents checking '$method' members.")
                }
                return SessionDeclaration.Unresolved
            }
            return existing
        }
        references[key] = SessionDeclaration.Visiting

        var declared = false
        if schema.TryGetProperty("properties", out let fields) && fields.ValueKind == JsonValueKind.Object {
            declared = fields.TryGetProperty("sessionId", out _)
            if let members = stableMembers {
                for field in fields.EnumerateObject() {
                    let memberPath = "$path/properties/${SchemaRules.Escape(field.Name)}"
                    let stable = members.Contains(field.Name)
                    let member = InspectMember(
                        field.Value,
                        memberPath,
                        anchor,
                        Dictionary[(string, string), MemberStability?]()
                    )
                    if stable && member.HasExperimental {
                        errors.Add("SG023 $memberPath: stable '$method' member cannot be experimental.")
                    } else if !stable {
                        if member.HasStable {
                            errors.Add("SG023 $memberPath: experimental '$method' member cannot be stable.")
                        } else if !member.AllExperimental && !member.Unresolved {
                            errors.Add("SG023 $memberPath: '$method' member requires x-stability: 'experimental'.")
                        }
                    }
                }
            }
        }

        var unresolved = false
        for keyword in []string{"$$ref", "$$recursiveRef"} {
            if schema.TryGetProperty(keyword, out let reference) {
                let status = InspectReference(schema, keyword, reference, path, anchor)
                if status == SessionDeclaration.Unresolved {
                    unresolved = true
                } else if status == SessionDeclaration.Declared {
                    declared = true
                }
            }
        }

        // Conditional members affect this object but cannot guarantee a sessionId.
        if HasApplicableConditional(schema) {
            for keyword in []string{"then", "else"} {
                if schema.TryGetProperty(keyword, out let branch) &&
                   Inspect(branch, "$path/$keyword", anchor) == SessionDeclaration.Unresolved {
                    unresolved = true
                }
            }
        }
        for keyword in []string{"dependentSchemas", "dependencies"} {
            if schema.TryGetProperty(keyword, out let branches) && branches.ValueKind == JsonValueKind.Object {
                for branch in branches.EnumerateObject() {
                    if Inspect(branch.Value, "$path/$keyword/${SchemaRules.Escape(branch.Name)}", anchor) == SessionDeclaration.Unresolved {
                        unresolved = true
                    }
                }
            }
        }

        for keyword in []string{"allOf", "anyOf", "oneOf"} {
            if !schema.TryGetProperty(keyword, out let branches) || branches.ValueKind != JsonValueKind.Array {
                continue
            }
            var count = 0
            var index = 0
            for branch in branches.EnumerateArray() {
                let status = Inspect(branch, "$path/$keyword/$index", anchor)
                if status == SessionDeclaration.Unresolved {
                    unresolved = true
                } else if status == SessionDeclaration.Declared {
                    count++
                }
                index++
            }
            // allOf merges declarations. An alternative alone must cover every possible branch.
            if count > 0 && (keyword == "allOf" || count == index) {
                declared = true
            }
        }
        let outcome = if unresolved {
            SessionDeclaration.Unresolved
        } else if declared {
            SessionDeclaration.Declared
        } else {
            SessionDeclaration.Missing
        }
        references[key] = outcome
        return outcome
    }

    private func InspectReference(
        schema JsonElement,
        keyword string,
        reference JsonElement,
        path string,
        dynamicAnchor JsonElement?
    ) SessionDeclaration {
        let target = if keyword == "$$recursiveRef" {
            api.ResolveRecursive(schema, reference, dynamicAnchor)
        } else {
            api.Resolve(schema, reference)
        }
        if let resolved = target {
            if resolved.ValueKind != JsonValueKind.Object {
                return SessionDeclaration.Missing
            }
            let targetAnchor = api.UpdateDynamicAnchor(resolved, dynamicAnchor)
            let key = (api.PathOf(resolved), api.AnchorPath(targetAnchor))
            if references.TryGetValue(key, out let status) {
                if status == SessionDeclaration.Visiting {
                    if stableMembers != nil {
                        errors.Add("SG023 $path/$keyword: cyclic reference prevents checking '$method' members.")
                    }
                    return SessionDeclaration.Unresolved
                }
                return status
            }
            return Inspect(resolved, "$path -> ${reference.GetString()}", dynamicAnchor)
        }
        // The reference profile reports invalid or unresolved references at their authored sites.
        return SessionDeclaration.Unresolved
    }

    // Check stability markers applied to the member itself via local references and
    // schema composition, without descending into child properties or items.
    private func InspectMember(
        schema JsonElement,
        path string,
        dynamicAnchor JsonElement?,
        states Dictionary[(string, string), MemberStability?]
    ) MemberStability {
        if schema.ValueKind != JsonValueKind.Object {
            return MemberStability(false, false, false, false)
        }
        let anchor = api.UpdateDynamicAnchor(schema, dynamicAnchor)
        let key = (api.PathOf(schema), api.AnchorPath(anchor))
        if states.TryGetValue(key, out let cached) {
            if cached == nil {
                errors.Add("SG023 $path: cyclic reference prevents checking '$method' member.")
                return MemberStability(false, false, false, true)
            }
            return cached
        }
        states[key] = nil

        var hasExperimental = false
        var allExperimental = false
        var hasStable = false
        var unresolved = false
        if schema.TryGetProperty("x-stability", out let marker) && marker.ValueKind == JsonValueKind.String {
            if marker.GetString() == "experimental" {
                hasExperimental = true
                allExperimental = true
            } else if marker.GetString() == "stable" {
                hasStable = true
            }
        }
        if opaqueRaw && IsRawJson(schema) {
            let boundary = MemberStability(hasExperimental, allExperimental, hasStable, false)
            states[key] = boundary
            return boundary
        }

        for keyword in []string{"$$ref", "$$recursiveRef"} {
            if schema.TryGetProperty(keyword, out let reference) {
                let result = InspectMemberReference(schema, keyword, reference, path, anchor, states)
                hasExperimental = hasExperimental || result.HasExperimental
                allExperimental = allExperimental || result.AllExperimental
                hasStable = hasStable || result.HasStable
                unresolved = unresolved || result.Unresolved
            }
        }

        if HasApplicableConditional(schema) {
            for keyword in []string{"then", "else"} {
                if schema.TryGetProperty(keyword, out let branch) {
                    let result = InspectMember(branch, "$path/$keyword", anchor, states)
                    hasExperimental = hasExperimental || result.HasExperimental
                    hasStable = hasStable || result.HasStable
                    unresolved = unresolved || result.Unresolved
                }
            }
        }
        for keyword in []string{"dependentSchemas", "dependencies"} {
            if schema.TryGetProperty(keyword, out let branches) && branches.ValueKind == JsonValueKind.Object {
                for branch in branches.EnumerateObject() {
                    let result = InspectMember(branch.Value, "$path/$keyword/${SchemaRules.Escape(branch.Name)}", anchor, states)
                    hasExperimental = hasExperimental || result.HasExperimental
                    hasStable = hasStable || result.HasStable
                    unresolved = unresolved || result.Unresolved
                }
            }
        }

        for keyword in []string{"allOf", "anyOf", "oneOf"} {
            if !schema.TryGetProperty(keyword, out let branches) || branches.ValueKind != JsonValueKind.Array {
                continue
            }
            var expCount = 0
            var index = 0
            for branch in branches.EnumerateArray() {
                let result = InspectMember(branch, "$path/$keyword/$index", anchor, states)
                hasExperimental = hasExperimental || result.HasExperimental
                hasStable = hasStable || result.HasStable
                unresolved = unresolved || result.Unresolved
                if result.AllExperimental {
                    expCount++
                }
                index++
            }
            if expCount > 0 && (keyword == "allOf" || expCount == index) {
                allExperimental = true
            }
        }

        let computed = MemberStability(hasExperimental, allExperimental, hasStable, unresolved)
        states[key] = computed
        return computed
    }

    private func InspectMemberReference(
        schema JsonElement,
        keyword string,
        reference JsonElement,
        path string,
        dynamicAnchor JsonElement?,
        states Dictionary[(string, string), MemberStability?]
    ) MemberStability {
        let target = if keyword == "$$recursiveRef" {
            api.ResolveRecursive(schema, reference, dynamicAnchor)
        } else {
            api.Resolve(schema, reference)
        }
        if let resolved = target {
            if resolved.ValueKind != JsonValueKind.Object {
                return MemberStability(false, false, false, false)
            }
            let targetAnchor = api.UpdateDynamicAnchor(resolved, dynamicAnchor)
            let key = (api.PathOf(resolved), api.AnchorPath(targetAnchor))
            if states.TryGetValue(key, out let existing) {
                if existing == nil {
                    errors.Add("SG023 $path/$keyword: cyclic reference prevents checking '$method' member.")
                    return MemberStability(false, false, false, true)
                }
                return existing
            }
            return InspectMember(resolved, "$path -> ${reference.GetString()}", dynamicAnchor, states)
        }
        return MemberStability(false, false, false, true)
    }
}
