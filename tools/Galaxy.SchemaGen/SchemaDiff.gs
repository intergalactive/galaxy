package Galaxy.Tools.SchemaGen

import System
import System.Collections.Generic
import System.Globalization
import System.Linq
import System.Text.Json

internal enum CompatDirection { Request, Response, Invariant, Persisted }

internal class SchemaDiffEngine {
    private let hasBreakOk bool
    private let asOf DateTimeOffset
    private let findings List[CompatFinding] = List[CompatFinding]()
    private let baseBundle CompatSchemaSet
    private let candidateBundle CompatSchemaSet
    internal let Errors List[string] = List[string]()

    internal init(hasBreakOk bool, asOf DateTimeOffset, baseBundle CompatSchemaSet, candidateBundle CompatSchemaSet) {
        this.hasBreakOk = hasBreakOk
        this.asOf = asOf
        this.baseBundle = baseBundle
        this.candidateBundle = candidateBundle
    }

    internal func Finish() []CompatFinding ->
        findings.OrderBy(f -> f.File, StringComparer.Ordinal).ThenBy(f -> f.Path, StringComparer.Ordinal)
            .ThenBy(f -> f.Kind, StringComparer.Ordinal).ToArray()

    internal func DiffRemovedRemoteDocument(file string, baseRoot JsonElement) {
        ValidateRemote(file, baseRoot)
        Report("group-removed", file, "", false, false, "Remote contract document was removed.")
    }

    internal func ValidateRemote(file string, root JsonElement) {
        let index = CompatSchemaIndex(root)
        index.RegisterApiGroups(true)
        index.Validate(file, Errors)
    }

    internal func DiffApiDocument(file string, baseRoot JsonElement, candRoot JsonElement, remote bool, versionBumped bool,
                                  remoteIncrease (CompatRemoteVersion, CompatRemoteVersion)? = nil) {
        DiffDocument(file, baseRoot, candRoot, true, remote, false, versionBumped, remoteIncrease)
    }

    internal func DiffDefinitionsDocument(file string, baseRoot JsonElement, candRoot JsonElement, versionBumped bool) {
        DiffDocument(file, baseRoot, candRoot, false, false, false, versionBumped)
    }

    internal func DiffSessionEvents(file string, baseRoot JsonElement, candRoot JsonElement) {
        DiffDocument(file, baseRoot, candRoot, false, false, true, false)
    }

    private func DiffDocument(file string, baseRoot JsonElement, candRoot JsonElement, api bool, remote bool, persisted bool,
                               bumped bool, remoteIncrease (CompatRemoteVersion, CompatRemoteVersion)? = nil) {
        let baseIndex = CompatSchemaIndex(baseRoot, file, baseBundle)
        let candIndex = CompatSchemaIndex(candRoot, file, candidateBundle)
        if api {
            baseIndex.RegisterApiGroups(remote)
            candIndex.RegisterApiGroups(remote)
        }
        if persisted {
            baseIndex.RegisterEvents()
            candIndex.RegisterEvents()
        }
        let priorErrors = Errors.Count
        baseIndex.Validate(file, Errors)
        candIndex.Validate(file, Errors)
        if Errors.Count != priorErrors || Same(baseRoot, candRoot) {
            return
        }
        if persisted && EventEnvelopeRelocation.ProvesEquivalent(baseRoot, candRoot, baseIndex, candIndex) {
            return
        }
        let baseUses = CompatUseSites(baseIndex)
        let candUses = CompatUseSites(candIndex)
        let groups = HashSet[string](StringComparer.Ordinal)
        if api {
            groups.UnionWith(CompatSchemaIndex.ApiGroupNames(baseRoot, remote))
            groups.UnionWith(CompatSchemaIndex.ApiGroupNames(candRoot, remote))
        }
        if SchemaBundle.IsBundleSchema(file) {
            AddBundleUses(baseBundle, baseUses)
            AddBundleUses(candidateBundle, candUses)
        } else {
            AddUses(baseRoot, baseUses, groups, persisted)
            AddUses(candRoot, candUses, groups, persisted)
        }
        let policy = DocumentProof(this, file, baseUses, candUses, persisted, bumped, remoteIncrease)
        policy.CompareRoot(baseRoot, candRoot, groups)
    }

    private func AddBundleUses(bundle CompatSchemaSet, uses CompatUseSites) {
        let noGroups = Array.Empty[string]()
        if let events = bundle.SessionEvents {
            AddUses(events, uses, noGroups, true)
            AddPersistedUses(events, uses)
        }
        if let api = bundle.Api {
            AddUses(api, uses, CompatSchemaIndex.ApiGroupNames(api, false), false)
        }
        if let diagnostics = bundle.LifecycleDiagnostics {
            AddUses(diagnostics, uses, noGroups, false)
        }
    }

    private func AddUses(root JsonElement, uses CompatUseSites, groups IEnumerable[string], persisted bool) {
        let excluded = HashSet[string](groups, StringComparer.Ordinal)
        if persisted {
            let _ = excluded.Add("events")
            RegisterEventUnions(root, uses)
        }
        uses.AddRoot(root, false, CompatDirection.Invariant, excluded)
        uses.AddDeclarationUses(root)
        for group in groups {
            AddMethodUses(Field(root, group), group, uses)
        }
        if persisted && Field(root, "events").ValueKind == JsonValueKind.Object {
            for entry in Field(root, "events").EnumerateObject() {
                uses.AddRoot(entry.Value, false, CompatDirection.Invariant)
            }
        }
    }

    private func RegisterEventUnions(root JsonElement, uses CompatUseSites) {
        uses.RegisterEventUnion(root)
        for key in []string{"definitions", "$$defs"} {
            let declarations = Field(root, key)
            uses.RegisterEventUnion(Field(declarations, "SessionEvent"))
            uses.RegisterEventUnion(Field(declarations, "SessionEventEnvelope"))
        }
    }

    private func AddPersistedUses(events JsonElement, uses CompatUseSites) {
        RegisterEventUnions(events, uses)
        uses.AddRoot(events, false, CompatDirection.Persisted, HashSet[string](StringComparer.Ordinal){"events"})
        for key in []string{"definitions", "$$defs"} {
            let declarations = Field(events, key)
            for name in []string{"SessionEvent", "SessionEventEnvelope"} {
                uses.AddRoot(Field(declarations, name), false, CompatDirection.Persisted)
            }
        }
        let payloads = Field(events, "events")
        if payloads.ValueKind == JsonValueKind.Object {
            for entry in payloads.EnumerateObject() {
                uses.AddRoot(entry.Value, false, CompatDirection.Persisted)
            }
        }
    }

    private func AddMethodUses(node JsonElement, group string, uses CompatUseSites) {
        if CompatSchemaIndex.IsApiLeaf(node) {
            let experimental = Text(node, "stability") == "experimental"
            for member in []string{"params", "result"} {
                uses.AddRoot(Field(node, member), experimental, MethodDirection(group, member))
            }
        } else if node.ValueKind == JsonValueKind.Object {
            for entry in node.EnumerateObject() {
                AddMethodUses(entry.Value, group, uses)
            }
        }
    }

    internal func Report(kind string, file string, path string, experimental bool, persisted bool, message string) {
        let waivable = experimental && !persisted && kind != "stability-lowered"
        findings.Add(CompatFinding(kind, file, path, if experimental { "experimental" } else { "stable" },
            waivable, waivable && hasBreakOk, message))
    }

    internal func WindowElapsed(node JsonElement) bool {
        return Field(node, "deprecated").ValueKind == JsonValueKind.True &&
            DateOnly.TryParseExact(Text(node, "x-deprecated-since"), "yyyy-MM-dd", CultureInfo.InvariantCulture, DateTimeStyles.None, out let date) &&
            date.Year < 9999 && date.AddMonths(2) <= DateOnly.FromDateTime(asOf.UtcDateTime)
    }

    shared {
        internal func MethodDirection(group string, member string) CompatDirection {
            let callback = group is "clientGlobal" or "clientSession"
            return if (member == "params") != callback { CompatDirection.Request } else { CompatDirection.Response }
        }

        internal func Experimental(node JsonElement, inherited bool) bool {
            let marker = Text(node, "x-stability")
            return if marker == "stable" { false } else if marker == "experimental" { true } else { inherited }
        }

        internal func IsAnnotation(key string) bool ->
            key is "description" or "title" or "examples" or "$$comment" or "deprecated" or "x-deprecated-since" or "x-replaced-by" or "x-raw-json" or "x-write-schema"

        internal func IsRef(key string) bool -> key is "$$ref" or "$$recursiveRef" or "$$dynamicRef"

        internal func OpaqueShape(node JsonElement, ignoreOneOf bool = false, ignoreConditions bool = false) bool {
            return node.ValueKind == JsonValueKind.Object && node.EnumerateObject().Any(p ->
                (p.Name == "oneOf" && !ignoreOneOf) ||
                (!ignoreConditions && (p.Name is "if" or "then" or "else")) ||
                p.Name is "allOf" or "anyOf" or "not" or
                "dependentSchemas" or "dependencies" or "patternProperties" or "unevaluatedProperties" or "propertyNames")
        }

        internal func HasReferenceSiblings(node JsonElement) bool ->
            node.EnumerateObject().Any(p -> !IsRef(p.Name) && !IsAnnotation(p.Name) &&
                p.Name != "x-stability" && !(p.Name is "definitions" or "$$defs"))

        internal func Same(left JsonElement, right JsonElement) bool {
            if left.ValueKind != right.ValueKind {
                return false
            }
            if left.ValueKind == JsonValueKind.Object {
                // Preserve authored object and property order in this identity fast path.
                let l = left.EnumerateObject().ToArray()
                let r = right.EnumerateObject().ToArray()
                return l.Length == r.Length && Enumerable.Range(0, l.Length).All(i ->
                    l[i].Name == r[i].Name && Same(l[i].Value, r[i].Value))
            }
            if left.ValueKind == JsonValueKind.Array {
                let l = left.EnumerateArray().ToArray()
                let r = right.EnumerateArray().ToArray()
                return l.Length == r.Length && Enumerable.Range(0, l.Length).All(i -> Same(l[i], r[i]))
            }
            return left.ValueKind == JsonValueKind.Undefined ||
                (if left.ValueKind == JsonValueKind.String { left.GetString() == right.GetString() } else { left.GetRawText() == right.GetRawText() })
        }
    }
}
