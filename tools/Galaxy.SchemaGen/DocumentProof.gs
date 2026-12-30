package Galaxy.Tools.SchemaGen

import System
import System.Collections.Generic
import System.Linq
import System.Text.Json

internal class DocumentProof {
    private let owner SchemaDiffEngine
    private let file string
    private let baseUses CompatUseSites
    private let candUses CompatUseSites
    private let persisted bool
    private let bumped bool
    private let remoteIncrease (CompatRemoteVersion, CompatRemoteVersion)?
    private let guardEventWaivers bool

    internal init(owner SchemaDiffEngine, file string, baseUses CompatUseSites, candUses CompatUseSites,
                  persisted bool, bumped bool, remoteIncrease (CompatRemoteVersion, CompatRemoteVersion)? = nil,
                  guardEventWaivers bool = false) {
        this.owner = owner
        this.file = file
        this.baseUses = baseUses
        this.candUses = candUses
        this.persisted = persisted
        this.bumped = bumped
        this.remoteIncrease = remoteIncrease
        this.guardEventWaivers = guardEventWaivers
    }

    internal func CompareRoot(before JsonElement, after JsonElement, groups HashSet[string]) {
        for key in groups {
            CompareGroup(Field(before, key), Field(after, key), Path("", key), key)
        }
        if persisted {
            let oldEvents = Field(before, "events")
            let newEvents = Field(after, "events")
            ComparePublicEventItems(oldEvents, newEvents)
            CompareEntries(oldEvents, newEvents, "/events", false, CompatDirection.Invariant)
        }
        for key in []string{"definitions", "$$defs"} {
            CompareEntries(Field(before, key), Field(after, key), Path("", key), false, CompatDirection.Invariant)
        }
        CompareSchema(before, after, "", false, CompatDirection.Invariant, groups)
    }

    private func CompareGroup(before JsonElement, after JsonElement, path string, group string) {
        if Same(before, after) {
            return
        }
        if before.ValueKind == JsonValueKind.Undefined && IsMethodTree(after) {
            return
        }
        if after.ValueKind == JsonValueKind.Undefined && IsMethodTree(before) {
            if !(bumped && CanRemoveGroup(before)) {
                Reject(if IsMethod(before) { "method-removed" } else { "group-removed" },
                    path, AllMethodsExperimental(before) && !baseUses.HasStableUse(before))
            }
            return
        }
        if before.ValueKind != JsonValueKind.Object || after.ValueKind != JsonValueKind.Object {
            Reject("unproven-change", path, false)
            return
        }
        if IsMethod(before) || IsMethod(after) {
            CompareMethod(before, after, path, group)
            return
        }
        for key in ChangedKeys(before, after) {
            CompareGroup(Field(before, key), Field(after, key), Path(path, key), group)
        }
    }

    private func CompareMethod(before JsonElement, after JsonElement, path string, group string) {
        let wasExperimental = Text(before, "stability") == "experimental"
        let nowExperimental = Text(after, "stability") == "experimental"
        let experimental = wasExperimental && nowExperimental
        for key in ChangedKeys(before, after) {
            let l = Field(before, key)
            let r = Field(after, key)
            let here = Path(path, key)
            if SchemaDiffEngine.IsAnnotation(key) ||
               (file == "api.schema.json" && key == "implName" && IsImplementationName(l) && IsImplementationName(r)) {
                continue
            }
            if key == "stability" && (nowExperimental || (wasExperimental && Text(after, "stability") == "stable")) {
                if !wasExperimental {
                    Reject("stability-lowered", here, false)
                }
                continue
            }
            if key is "params" or "result" {
                if l.ValueKind == JsonValueKind.Undefined || r.ValueKind == JsonValueKind.Undefined {
                    Reject(if key == "params" { "params-changed" } else { "result-changed" }, here,
                        experimental && !baseUses.HasStableUse(l) && !candUses.HasStableUse(r))
                } else {
                    CompareSchema(l, r, here, experimental, SchemaDiffEngine.MethodDirection(group, key))
                }
            } else {
                Reject("unproven-change", here, experimental && !baseUses.HasStableUse(before) && !candUses.HasStableUse(after))
            }
        }
    }

    private func IsImplementationName(value JsonElement) bool ->
        value.ValueKind == JsonValueKind.Undefined ||
        (value.ValueKind == JsonValueKind.String && !string.IsNullOrWhiteSpace(value.GetString()))

    private func CompareSchema(before JsonElement, after JsonElement, path string, inherited bool, direction CompatDirection,
                               rootGroups HashSet[string]? = nil, eventDeclaration bool = false, commonSchema JsonElement? = nil) {
        if Same(before, after) {
            return
        }
        let persistedUse = baseUses.Persisted(before) || candUses.Persisted(after)
        if (!persisted && persistedUse) ||
           (guardEventWaivers && (baseUses.IsReferenced(before) || candUses.IsReferenced(after))) {
            DocumentProof(owner, file, baseUses, candUses, true, false)
                .CompareSchema(before, after, path, inherited, if persistedUse { CompatDirection.Invariant } else { direction },
                    rootGroups, eventDeclaration, commonSchema)
            return
        }
        let experimental = (!eventDeclaration || inherited) && IsExperimental(before, after, inherited)
        let wholeNodeExperimental = experimental && !baseUses.HasStableUse(before) && !candUses.HasStableUse(after)
        if before.ValueKind != JsonValueKind.Object || after.ValueKind != JsonValueKind.Object {
            RejectEdit("unproven-change", path, wholeNodeExperimental, before, after)
            return
        }
        let beforeVersion = if eventDeclaration { VersionedEventArray(before) } else { nil }
        let afterVersion = if eventDeclaration { VersionedEventArray(after) } else { nil }
        let handledVersion = afterVersion != nil && ProvesVersionedEventArray(before, after, beforeVersion, afterVersion, path)
        let publicItemSite = file == "session-events.schema.json" && path.StartsWith("/events/", StringComparison.Ordinal) &&
            path.Split('/').Length == 5 && path.Split('/')[3] == "properties"
        let restrictiveUse = AnnotationSensitive(before, after)
        let changes = ChangedKeys(before, after).Where(key -> !SchemaDiffEngine.IsAnnotation(key) &&
            !(publicItemSite && key == "x-public-items") &&
            !(handledVersion && (key is "if" or "then" or "else")) &&
            !(persisted && !restrictiveUse && key == "additionalProperties" &&
                (Field(before, key).ValueKind is JsonValueKind.Undefined or JsonValueKind.True) &&
                (Field(after, key).ValueKind is JsonValueKind.Undefined or JsonValueKind.True)) &&
            !(eventDeclaration && (key is "visibility" or "stability")) &&
            (rootGroups == nil || (!rootGroups.Contains(key) && !(persisted && key == "events") &&
                !(key is "definitions" or "$$defs")))).ToArray()
        if changes.Length == 0 {
            return
        }
        if persisted && !restrictiveUse &&
           (ProvesHistoricalObjectAlternative(before, after) ||
            (!UsedInDirection(before, after, CompatDirection.Response) &&
             ProvesOpenObjectAlternativeWidening(before, after))) { return }
        if changes.Contains("x-stability", StringComparer.Ordinal) {
            let marker = Field(after, "x-stability")
            if marker.ValueKind != JsonValueKind.Undefined && !(Text(after, "x-stability") is "stable" or "experimental") {
                Reject("unproven-change", Path(path, "x-stability"), false)
            } else if !SchemaDiffEngine.Experimental(before, inherited) && SchemaDiffEngine.Experimental(after, inherited) {
                Reject("stability-lowered", Path(path, "x-stability"), false)
            }
        }
        let eventContainer = persisted && (path is "" or "/definitions/SessionEvent" or "/$$defs/SessionEvent" or
            "/definitions/SessionEventEnvelope" or "/$$defs/SessionEventEnvelope")
        let opaqueUse = baseUses.Opaque(before) || candUses.Opaque(after)
        let handledChoices = !opaqueUse && eventContainer && changes.Contains("oneOf", StringComparer.Ordinal) &&
            CompareEventChoices(before, after, Path(path, "oneOf"))
        let structural = changes.Where(key -> key != "x-stability" && !(handledChoices && key == "oneOf")).ToArray()
        if structural.Length == 0 {
            return
        }
        // Inclusion proofs assume widening (or narrowing) carries through to every enclosing schema.
        if restrictiveUse && !SameEffectiveSchema(before, after, HashSet[(JsonElement, JsonElement)]()) {
            RejectEdit("unproven-change", Path(path, structural[0]), wholeNodeExperimental, before, after)
            return
        }
        let bothDirections = (direction == CompatDirection.Request || UsedInDirection(before, after, CompatDirection.Request)) &&
            (direction == CompatDirection.Response || UsedInDirection(before, after, CompatDirection.Response))
        if bothDirections || SchemaDiffEngine.OpaqueShape(before, ignoreConditions: handledVersion && beforeVersion != nil) ||
           SchemaDiffEngine.OpaqueShape(after, ignoreConditions: handledVersion) ||
           HasReference(before) || HasReference(after) {
            RejectEdit("unproven-change", Path(path, structural[0]), wholeNodeExperimental, before, after)
            return
        }
        let simpleObject = IsSimpleObject(before, rootGroups, eventDeclaration) && IsSimpleObject(after, rootGroups, eventDeclaration)
        if opaqueUse {
            if !simpleObject || structural.Length != 1 || structural[0] != "properties" ||
               !ProvesComposedAdditions(before, after) {
                RejectEdit("unproven-change", Path(path, structural[0]), wholeNodeExperimental, before, after)
            }
            return
        }
        let simpleScalar = IsSimpleScalar(before) && IsSimpleScalar(after)
        let proofDirection = if UsedInDirection(before, after, CompatDirection.Invariant) {
            CompatDirection.Invariant
        } else { direction }
        for key in structural {
            let l = Field(before, key)
            let r = Field(after, key)
            let here = Path(path, key)
            if key is "definitions" or "$$defs" {
                CompareEntries(l, r, here, experimental, CompatDirection.Invariant)
            } else if key == "properties" && simpleObject {
                CompareProperties(before, after, here, experimental, direction, commonSchema, eventDeclaration)
            } else if key == "required" && simpleObject {
                CompareRequired(before, after, path, experimental)
            } else if IsRemoteVersionIncrease(before, after, key) {
                continue
            } else if key == "x-extensible-enum" && !PersistedEdit(before, after) &&
                      Text(before, "type") == "string" && Text(after, "type") == "string" &&
                      StringSet(l) != nil && StringSet(r)?.IsSupersetOf(StringSet(l)!!) == true {
                continue
            } else if simpleScalar && proofDirection != CompatDirection.Invariant &&
                      ProvesScalarInclusion(key, if proofDirection == CompatDirection.Request { l } else { r },
                                                  if proofDirection == CompatDirection.Request { r } else { l }) {
                continue
            } else {
                RejectEdit("unproven-change", here, wholeNodeExperimental, before, after)
            }
        }
    }

    private func ProvesHistoricalObjectAlternative(before JsonElement, after JsonElement) bool {
        if !IsOpenObjectAlternatives(after) || Text(before, "type") != "object" { return false }
        let oldArm = Field(after, "anyOf")[1]
        let legacy = if RefArm(oldArm) { candUses.Resolve(oldArm, "$$ref") ?? oldArm } else { oldArm }
        if !Same(before, legacy) ||
           before.EnumerateObject().Any(entry -> baseUses.HasReferenceInto(entry.Value)) ||
           !after.EnumerateObject().All(entry -> (entry.Name is "type" or "properties" or "required" or "additionalProperties" or "anyOf") ||
               SchemaDiffEngine.IsAnnotation(entry.Name) || Same(Field(before, entry.Name), entry.Value)) {
            return false
        }
        let properties = Field(after, "properties")
        let required = StringSet(Field(after, "required"))
        let originalRequired = StringSet(Field(before, "required"))
        return IsMap(properties) && properties.EnumerateObject().All(entry -> Same(Field(Field(before, "properties"), entry.Name), entry.Value)) &&
            required != nil && originalRequired?.IsSupersetOf(required) == true
    }

    private func ProvesVersionedEventArray(before JsonElement, after JsonElement, prior EventArrayVersion?,
                                           next EventArrayVersion, path string) bool {
        let oldArray = Field(Field(before, "properties"), next.ArrayName)
        if prior != nil && (prior.Member != next.Member || prior.ArrayName != next.ArrayName) { return false }
        if prior?.AdditionalMember != next.AdditionalMember &&
           !(file == "session-events.schema.json" && path == "/events/user.message" && prior != nil &&
             prior.AdditionalMember == nil && next.AdditionalMember == "attachmentXmlVersion") { return false }
        if prior == nil && (SchemaDiffEngine.OpaqueShape(before) || HasReference(before)) { return false }
        let oldMarker = prior?.MarkerSchema ?? DirectPropertyRule(before, next.Member)
        if oldMarker.ValueKind != JsonValueKind.False {
            if !SameEffectiveSchema(oldMarker, next.MarkerSchema, HashSet[(JsonElement, JsonElement)]()) { return false }
            let oldMarked = Field(if prior?.CurrentArray.ValueKind == JsonValueKind.Object { prior!!.CurrentArray } else { oldArray }, "items")
            let newMarked = Field(if next.CurrentArray.ValueKind == JsonValueKind.Undefined {
                Field(Field(after, "properties"), next.ArrayName)
            } else { next.CurrentArray }, "items")
            // This writer already admitted all marked attachments against the current shapes.
            let attachmentTransition = file == "session-events.schema.json" && path == "/events/user.message" &&
                next.Member == "__galaxyAttachmentShapes" && next.ArrayName == "attachments" &&
                prior != nil && prior.CurrentArray.ValueKind == JsonValueKind.Undefined &&
                next.CurrentArray.ValueKind == JsonValueKind.Object && Field(next.MarkerSchema, "minimum").GetInt32() == 1 &&
                Text(oldMarked, "$$ref") == "#/definitions/MessageAttachment" &&
                Text(newMarked, "$$ref") == "#/definitions/CurrentMessageAttachment" &&
                ProvesWriterAttachmentInclusion(oldMarked, newMarked)
            if !attachmentTransition && !SameEffectiveSchema(oldMarked, newMarked, HashSet[(JsonElement, JsonElement)]()) {
                return false
            }
        }
        let legacy = prior?.LegacyArray ?? oldArray
        return SameEffectiveSchema(Field(legacy, "items"), Field(next.LegacyArray, "items"), HashSet[(JsonElement, JsonElement)]())
    }

    private func EffectivePublicItems(array JsonElement, legacy JsonElement, uses CompatUseSites) JsonElement {
        return uses.Resolve(array, "x-public-items") ?? Field(legacy, "items")
    }

    private func ComparePublicEventItems(before JsonElement, after JsonElement) {
        if before.ValueKind != JsonValueKind.Object || after.ValueKind != JsonValueKind.Object { return }
        for event in before.EnumerateObject() {
            let candidate = Field(after, event.Name)
            let properties = Field(event.Value, "properties")
            if properties.ValueKind != JsonValueKind.Object { continue }
            let oldVersion = VersionedEventArray(event.Value)
            let newVersion = VersionedEventArray(candidate)
            for property in properties.EnumerateObject() {
                let oldArray = property.Value
                let newArray = Field(Field(candidate, "properties"), property.Name)
                if Text(oldArray, "type") != "array" || Text(newArray, "type") != "array" ||
                   (Field(oldArray, "x-public-items").ValueKind == JsonValueKind.Undefined &&
                    Field(newArray, "x-public-items").ValueKind == JsonValueKind.Undefined) { continue }
                let oldItems = EffectivePublicItems(oldArray, if oldVersion?.ArrayName == property.Name { oldVersion!!.LegacyArray } else { oldArray }, baseUses)
                let newItems = EffectivePublicItems(newArray, if newVersion?.ArrayName == property.Name { newVersion!!.LegacyArray } else { newArray }, candUses)
                if !ProvesPublicItemInclusion(oldItems, newItems) {
                    Reject("unproven-change", Path(Path(Path("/events", event.Name), "properties"), property.Name) + "/x-public-items", false)
                }
            }
        }
    }

    private func ResolveAliases(node JsonElement, uses CompatUseSites) JsonElement {
        let visited = HashSet[JsonElement]()
        var target = node
        while RefArm(target) && visited.Add(target) {
            if let resolved = uses.Resolve(target, "$$ref") { target = resolved }
            else { break }
        }
        return target
    }

    private func ProvesOpenObjectAlternativeWidening(before JsonElement, after JsonElement) bool {
        // Keep the wrapper and legacy arm unchanged; allow only optional nulls in the current arm.
        if !IsOpenObjectAlternatives(before) || !IsOpenObjectAlternatives(after) ||
           ChangedKeys(before, after).Any(key -> key != "anyOf") ||
           before.EnumerateObject().Any(entry -> entry.Name != "anyOf" &&
               !SameEffectiveSchema(entry.Value, Field(after, entry.Name), HashSet[(JsonElement, JsonElement)]())) { return false }
        let oldArms = Field(before, "anyOf")
        let newArms = Field(after, "anyOf")
        if !SameEffectiveSchema(oldArms[1], newArms[1], HashSet[(JsonElement, JsonElement)]()) { return false }

        let oldCurrent = ResolveAliases(oldArms[0], baseUses)
        let newCurrent = ResolveAliases(newArms[0], candUses)
        return ProvesOptionalStringNullWidening(oldCurrent, newCurrent)
    }

    private func ProvesOptionalStringNullWidening(oldCurrent JsonElement, newCurrent JsonElement) bool {
        if !IsPlainOpenAlternativeArm(oldCurrent) || !IsPlainOpenAlternativeArm(newCurrent) ||
           ChangedKeys(oldCurrent, newCurrent).Any(key -> key is not ("properties" or "visibility")) { return false }
        let oldFields = Field(oldCurrent, "properties")
        let newFields = Field(newCurrent, "properties")
        let required = StringSet(Field(oldCurrent, "required"))
        if oldFields.ValueKind != JsonValueKind.Object || newFields.ValueKind != JsonValueKind.Object ||
           required == nil || !Keys(oldFields).SequenceEqual(Keys(newFields), StringComparer.Ordinal) { return false }
        return oldFields.EnumerateObject().All(entry -> {
            let next = Field(newFields, entry.Name)
            if SameEffectiveSchema(entry.Value, next, HashSet[(JsonElement, JsonElement)]()) { return true }
            return !required.Contains(entry.Name) && IsSimpleScalar(entry.Value) && IsSimpleScalar(next) &&
                Text(entry.Value, "type") == "string" && ScalarTypes(Field(next, "type"))?.SetEquals([]string{"string", "null"}) == true &&
                ChangedKeys(entry.Value, next).All(key -> key == "type")
        })
    }

    private func IsPlainOpenAlternativeArm(node JsonElement) bool ->
        Text(node, "type") == "object" && Field(node, "additionalProperties").ValueKind == JsonValueKind.True &&
        node.EnumerateObject().All(entry -> (entry.Name is "type" or "properties" or "required" or "additionalProperties" or "visibility") ||
            (entry.Name != "x-raw-json" && SchemaDiffEngine.IsAnnotation(entry.Name)))

    private func ProvesWriterAttachmentInclusion(before JsonElement, after JsonElement) bool {
        let left = ResolveAliases(before, baseUses)
        let right = ResolveAliases(after, candUses)
        if Text(left, "type") != "object" || Text(left, "x-discriminator") != "type" ||
           left.EnumerateObject().Any(entry -> !(entry.Name is "type" or "x-discriminator" or "oneOf") &&
               (entry.Name == "x-raw-json" || !SchemaDiffEngine.IsAnnotation(entry.Name))) { return false }
        return ProvesDiscriminatedItemInclusion(left, right, (oldArm, newArm, tag) -> {
            // Only these variants used historical alternatives outside the marked writer's admission shape.
            let writerRef = switch tag {
                case "directory": "#/definitions/SendAttachmentDirectoryData"
                case "selection": "#/definitions/SendAttachmentSelectionData"
                case "extension_context": "#/definitions/SendAttachmentExtensionContextData"
                default: ""
            }
            if writerRef == "" {
                return SameEffectiveSchema(oldArm, newArm, HashSet[(JsonElement, JsonElement)]())
            }
            if !IsOpenObjectAlternatives(oldArm) { return false }
            let current = Field(oldArm, "anyOf")[0]
            if Text(current, "$$ref") != writerRef { return false }
            let writer = ResolveAliases(current, baseUses)
            if tag == "directory" {
                // Admission also accepts an explicit null name even though the old send schema did not say so.
                let displayName = Field(Field(newArm, "properties"), "displayName")
                return ScalarTypes(Field(displayName, "type"))?.SetEquals([]string{"string", "null"}) == true &&
                    ProvesOptionalStringNullWidening(writer, newArm)
            }
            return SameEffectiveSchema(writer, newArm, HashSet[(JsonElement, JsonElement)]())
        }, allowInternalVisibility: true)
    }

    private func ProvesPublicItemInclusion(before JsonElement, after JsonElement) bool {
        if SameEffectiveSchema(before, after, HashSet[(JsonElement, JsonElement)]()) { return true }
        let left = ResolveAliases(before, baseUses)
        let right = ResolveAliases(after, candUses)
        if RestrictiveUse(before, after) || RestrictiveUse(left, right) { return false }
        if IsSimpleScalar(left) && IsSimpleScalar(right) {
            return ChangedKeys(left, right).All(key -> SchemaDiffEngine.IsAnnotation(key) ||
                ProvesScalarInclusion(key, Field(left, key), Field(right, key)))
        }
        return ProvesDiscriminatedItemInclusion(left, right, (oldArm, newArm, _) ->
            SameEffectiveSchema(oldArm, newArm, HashSet[(JsonElement, JsonElement)]()) ||
            ProvesHistoricalObjectAlternative(oldArm, newArm) || ProvesOpenObjectAlternativeWidening(oldArm, newArm))
    }

    private func ProvesDiscriminatedItemInclusion(left JsonElement, right JsonElement,
                                                includes Func[JsonElement, JsonElement, string, bool],
                                                allowInternalVisibility bool = false) bool {
        // Distinct required tags prevent widening an arm from making two arms overlap.
        let oldArms = Field(left, "oneOf")
        let newArms = Field(right, "oneOf")
        let tag = Text(left, "x-discriminator")
        if tag.Length == 0 || !ChangedKeys(left, right).All(key -> key == "oneOf" ||
           (key == "visibility" && allowInternalVisibility && Text(right, key) == "internal") ||
           (SchemaDiffEngine.IsAnnotation(key) && (!allowInternalVisibility || key != "x-raw-json"))) ||
           oldArms.ValueKind != JsonValueKind.Array || newArms.ValueKind != JsonValueKind.Array ||
           oldArms.GetArrayLength() != newArms.GetArrayLength() { return false }
        let tags = HashSet[string](StringComparer.Ordinal)
        return oldArms.EnumerateArray().Zip(newArms.EnumerateArray(), (a, b) -> {
            let oldArm = ResolveAliases(a, baseUses)
            let newArm = ResolveAliases(b, candUses)
            let oldTag = Field(Field(Field(oldArm, "properties"), tag), "const")
            let newTag = Field(Field(Field(newArm, "properties"), tag), "const")
            return oldTag.ValueKind == JsonValueKind.String && tags.Add(oldTag.GetString()!!) && Same(oldTag, newTag) &&
                StringSet(Field(oldArm, "required"))?.Contains(tag) == true &&
                StringSet(Field(newArm, "required"))?.Contains(tag) == true &&
                (!RestrictiveUse(oldArm, newArm) || SameEffectiveSchema(oldArm, newArm, HashSet[(JsonElement, JsonElement)]())) &&
                includes(oldArm, newArm, oldTag.GetString()!!)
        }).All(included -> included)
    }

    private func RestrictiveUse(before JsonElement, after JsonElement) bool ->
        baseUses.HasRestrictiveUse(before) || candUses.HasRestrictiveUse(after)

    // `additionalProperties: true` evaluates properties, so it matters wherever unevaluated* keywords can observe it:
    // at a restrictive use (which includes siblings of unevaluated*) and on a node that declares unevaluated* itself.
    private func AnnotationSensitive(before JsonElement, after JsonElement) bool ->
        RestrictiveUse(before, after) || DeclaresUnevaluated(before) || DeclaresUnevaluated(after)

    private func DeclaresUnevaluated(node JsonElement) bool ->
        node.ValueKind == JsonValueKind.Object &&
        node.EnumerateObject().Any(field -> field.Name is "unevaluatedProperties" or "unevaluatedItems")

    private func SameEffectiveSchema(before JsonElement, after JsonElement, visited HashSet[(JsonElement, JsonElement)]) bool {
        if !visited.Add((before, after)) { return true }
        let schemaSite = baseUses.IsSchemaSite(before) && candUses.IsSchemaSite(after)
        let left = if schemaSite && RefArm(before) { baseUses.Resolve(before, "$$ref") ?? before } else { before }
        let right = if schemaSite && RefArm(after) { candUses.Resolve(after, "$$ref") ?? after } else { after }
        if !left.Equals(before) || !right.Equals(after) { return SameEffectiveSchema(left, right, visited) }
        if left.ValueKind != right.ValueKind { return false }
        if left.ValueKind == JsonValueKind.Object {
            let annotationNeutral = !AnnotationSensitive(left, right)
            let skip Func[JsonProperty, bool] = field -> schemaSite &&
                ((field.Name != "x-raw-json" && SchemaDiffEngine.IsAnnotation(field.Name)) ||
                 (annotationNeutral && field.NameEquals("additionalProperties") && field.Value.ValueKind == JsonValueKind.True))
            let old = left.EnumerateObject().Where(field -> !skip(field)).ToArray()
            return old.Length == right.EnumerateObject().Count(field -> !skip(field)) && old.All(field ->
                right.TryGetProperty(field.Name, out let other) && SameEffectiveSchema(field.Value, other, visited))
        }
        if left.ValueKind == JsonValueKind.Array {
            return left.GetArrayLength() == right.GetArrayLength() &&
                Enumerable.Range(0, left.GetArrayLength()).All(i -> SameEffectiveSchema(left[i], right[i], visited))
        }
        return Same(left, right)
    }

    private func ProvesComposedAdditions(before JsonElement, after JsonElement) bool {
        if Text(before, "type") != "object" || Text(after, "type") != "object" ||
           !(Field(before, "additionalProperties").ValueKind is JsonValueKind.Undefined or JsonValueKind.True) ||
           !(Field(after, "additionalProperties").ValueKind is JsonValueKind.Undefined or JsonValueKind.True) {
            return false
        }
        let left = Field(before, "properties")
        let right = Field(after, "properties")
        let oldKeys = Keys(left)
        let required = StringSet(Field(after, "required"))
        if !IsMap(left) || !IsMap(right) ||
           !oldKeys.SequenceEqual(Keys(right).Where(key -> Field(left, key).ValueKind != JsonValueKind.Undefined), StringComparer.Ordinal) {
            return false
        }
        return ChangedKeys(left, right).All(key -> Field(left, key).ValueKind == JsonValueKind.Undefined &&
            IsSchema(Field(right, key)) && required?.Contains(key) != true &&
            baseUses.PermitsAddition(before, key) && candUses.PermitsAddition(after, key))
    }

    private func IsRemoteVersionIncrease(before JsonElement, after JsonElement, keyword string) bool {
        if let increase = remoteIncrease {
            let (old, next) = increase
            return old.Keyword == keyword && next.Keyword == keyword && old.Schema.Equals(before) && next.Schema.Equals(after)
        }
        return false
    }

    private func UsedInDirection(before JsonElement, after JsonElement, direction CompatDirection) bool ->
        baseUses.HasDirection(before, direction) || candUses.HasDirection(after, direction)

    private func CompareEventChoices(before JsonElement, after JsonElement, path string) bool {
        let left = TaggedBranches(before)
        let right = TaggedBranches(after)
        let beforeChoices = Field(before, "oneOf")
        let afterChoices = Field(after, "oneOf")
        if left == nil || right == nil {
            // Record definitions are checked separately; appending disjoint references preserves every old index.
            return baseUses.HasDisjointEventRecords(before) && candUses.HasDisjointEventRecords(after) &&
                beforeChoices.GetArrayLength() < afterChoices.GetArrayLength() &&
                beforeChoices.EnumerateArray().Zip(afterChoices.EnumerateArray(), (l, r) -> Same(l, r)).All(same -> same)
        }
        // A pointer into an array uses its authored index, not its event tag.
        if (baseUses.HasReferenceInto(beforeChoices, positionalOnly: true) ||
            candUses.HasReferenceInto(afterChoices, positionalOnly: true)) &&
            beforeChoices.EnumerateArray().Zip(afterChoices.EnumerateArray(),
                (l, r) -> EventBranchTag(l) != EventBranchTag(r)).Any(changed -> changed) {
            Reject("event-branch-position-changed", path, false)
            return true
        }
        for (tag, branch) in left {
            let here = Path(path, tag)
            let wasPinned = DirectlyPinned(branch)
            let wasExperimental = ExperimentalEvent(branch)
            if !right.TryGetValue(tag, out let replacement) {
                owner.Report("event-type-removed", file, here, wasExperimental && !baseUses.HasStableUse(branch),
                    !wasPinned || baseUses.IsReferenced(branch) || baseUses.HasReferenceInto(branch), "Event type was removed.")
                continue
            }
            let pinned = DirectlyPinned(replacement)
            if wasPinned != pinned {
                Reject("event-persistence-changed", here, wasExperimental)
            }
            let policy = if wasPinned && pinned {
                DocumentProof(owner, file, baseUses, candUses, false, false, guardEventWaivers: true)
            } else { this }
            policy.CompareEvent(branch, replacement, here, before)
        }
        return true
    }

    private func CompareEvent(before JsonElement, after JsonElement, path string, eventEnvelope JsonElement? = nil) {
        let wasExperimental = ExperimentalEvent(before)
        let nowExperimental = ExperimentalEvent(after)
        if !wasExperimental && nowExperimental {
            Reject("stability-lowered", Path(path, "stability"), false)
        }
        let oldVisibility = Text(before, "visibility")
        let newVisibility = Text(after, "visibility")
        if (oldVisibility != newVisibility && (oldVisibility == "internal" || newVisibility == "internal")) ||
           !(newVisibility is "" or "public" or "internal") {
            owner.Report("event-visibility-changed", file, Path(path, "visibility"), false, true, "Event visibility changed.")
        }
        if Text(before, "stability") != Text(after, "stability") &&
            (!(Text(after, "stability") is "stable" or "experimental") &&
                !(newVisibility == "internal" && Field(after, "stability").ValueKind == JsonValueKind.Undefined)) {
            Reject("unproven-change", Path(path, "stability"), false)
        }
        CompareSchema(before, after, path, wasExperimental && nowExperimental, CompatDirection.Invariant,
            eventDeclaration: true, commonSchema: eventEnvelope)
    }

    private func CompareEntries(before JsonElement, after JsonElement, path string, inherited bool, direction CompatDirection) {
        if Same(before, after) {
            return
        }
        if !IsMap(before) || !IsMap(after) {
            Reject("unproven-change", path, inherited)
            return
        }
        for key in ChangedKeys(before, after) {
            let l = Field(before, key)
            let r = Field(after, key)
            let here = Path(path, key)
            if l.ValueKind == JsonValueKind.Undefined && IsSchema(r) {
                continue
            }
            if r.ValueKind == JsonValueKind.Undefined {
                let experimental = IsExperimental(l, r, inherited) && !baseUses.HasStableUse(l)
                if PersistedEdit(l, r) || !bumped || !owner.WindowElapsed(l) {
                    RejectEdit(if path == "/events" { "event-type-removed" } else { "definition-removed" }, here, experimental, l, r)
                }
            } else if path == "/events" {
                CompareEvent(l, r, here)
            } else {
                CompareSchema(l, r, here, inherited, direction)
            }
        }
    }

    private func CompareProperties(before JsonElement, after JsonElement, path string, inherited bool,
                                   direction CompatDirection, commonSchema JsonElement?, eventDeclaration bool) {
        let left = Field(before, "properties")
        let right = Field(after, "properties")
        if !IsMap(left) || !IsMap(right) {
            RejectEdit("unproven-change", path, inherited, before, after)
            return
        }
        let leftKeys = Keys(left).Where(key -> Field(right, key).ValueKind != JsonValueKind.Undefined)
        let rightKeys = Keys(right).Where(key -> Field(left, key).ValueKind != JsonValueKind.Undefined)
        if !leftKeys.SequenceEqual(rightKeys, StringComparer.Ordinal) {
            RejectEdit("property-order-changed", path, IsWholeNodeExperimental(before, after, inherited), before, after)
        }
        let wasRequired = StringSet(Field(before, "required")) ?? HashSet[string](StringComparer.Ordinal)
        let nowRequired = StringSet(Field(after, "required")) ?? HashSet[string](StringComparer.Ordinal)
        let extra = Field(before, "additionalProperties")
        let candidateExtra = Field(after, "additionalProperties")
        for key in ChangedKeys(left, right) {
            let l = Field(left, key)
            let r = Field(right, key)
            let here = Path(path, key)
            let commonRule = CommonPropertyRule(commonSchema, key, eventDeclaration)
            if l.ValueKind == JsonValueKind.Undefined && IsSchema(r) &&
               !nowRequired.Contains(key) && (extra.ValueKind is JsonValueKind.Undefined or JsonValueKind.True) &&
               (commonRule == nil || AcceptsEnvelopeProperty(commonRule.Value, r)) {
                continue
            }
            let experimental = IsExperimental(l, r, inherited)
            if r.ValueKind == JsonValueKind.Undefined {
                let persistedField = PersistedEdit(l, r)
                let eligible = owner.WindowElapsed(l) && (if persistedField {
                    !wasRequired.Contains(key) && AcceptsRemainingField(candidateExtra, l)
                } else { bumped })
                if !eligible {
                    RejectEdit(if persistedField && wasRequired.Contains(key) { "required-persisted-field-removed" } else { "field-removed" },
                        here, experimental && !baseUses.HasStableUse(l), l, r)
                }
            } else if l.ValueKind == JsonValueKind.Undefined {
                // Explicit properties take precedence over additionalProperties.
                // Pattern-bearing objects are opaque and check both whole nodes.
                RejectEdit("unproven-change", here, experimental && !candUses.HasStableUse(r) &&
                    !baseUses.HasStableUse(extra) && !candUses.HasStableUse(candidateExtra), extra, r)
            } else {
                CompareSchema(l, r, here, inherited, direction, commonSchema: commonRule)
            }
        }
    }

    private func AcceptsRemainingField(extra JsonElement, field JsonElement) bool ->
        (extra.ValueKind is JsonValueKind.Undefined or JsonValueKind.True) ||
        (extra.ValueKind == JsonValueKind.Object && (extra.GetPropertyCount() == 0 || SameWireShape(field, extra)))

    private func CommonPropertyRule(commonSchema JsonElement?, key string, eventDeclaration bool) JsonElement? {
        if commonSchema == nil || commonSchema.Value.ValueKind == JsonValueKind.True {
            return nil
        }
        let common = commonSchema.Value
        if common.ValueKind != JsonValueKind.Object ||
           SchemaDiffEngine.OpaqueShape(common, ignoreOneOf: eventDeclaration) || HasReference(common) {
            // A present but undefined rule keeps an opaque ancestor unknown at every depth.
            return default(JsonElement)
        }
        let property = Field(Field(common, "properties"), key)
        if property.ValueKind != JsonValueKind.Undefined { return property }
        let extras = Field(common, "additionalProperties")
        return if extras.ValueKind is JsonValueKind.Undefined or JsonValueKind.True { nil } else { extras }
    }

    private func AcceptsEnvelopeProperty(commonRule JsonElement, branchRule JsonElement) bool {
        return branchRule.ValueKind == JsonValueKind.True ||
            (branchRule.ValueKind == JsonValueKind.Object && branchRule.EnumerateObject().All(p -> SchemaDiffEngine.IsAnnotation(p.Name))) ||
            SameWireShape(commonRule, branchRule) ||
            (IsSimpleScalar(commonRule) && IsSimpleScalar(branchRule) && ChangedKeys(commonRule, branchRule).All(keyword ->
                SchemaDiffEngine.IsAnnotation(keyword) ||
                ProvesScalarInclusion(keyword, Field(commonRule, keyword), Field(branchRule, keyword))))
    }

    private func CompareRequired(before JsonElement, after JsonElement, path string, inherited bool) {
        let left = StringSet(Field(before, "required")) ?? HashSet[string](StringComparer.Ordinal)
        let right = StringSet(Field(after, "required")) ?? HashSet[string](StringComparer.Ordinal)
        let oldFields = Field(before, "properties")
        let newFields = Field(after, "properties")
        for key in right.Where(key -> !left.Contains(key)) {
            RejectEdit("field-made-required", Path(Path(path, "properties"), key),
                inherited && RequiredRuleIsExperimental(before, after, key, inherited),
                DirectPropertyRule(before, key), DirectPropertyRule(after, key))
        }
        let claimed = HashSet[string](StringComparer.Ordinal)
        for key in left.Where(key -> !right.Contains(key)).Order(StringComparer.Ordinal) {
            let old = Field(oldFields, key)
            let retained = Field(newFields, key)
            let experimental = RequiredRuleIsExperimental(before, after, key, inherited)
            let oldRule = DirectPropertyRule(before, key)
            let newRule = DirectPropertyRule(after, key)
            let persistedField = PersistedEdit(oldRule, newRule)
            if persistedField && IsDualWrite(old, retained, oldFields, newFields, right, claimed) {
                continue
            }
            if !persistedField && bumped && retained.ValueKind == JsonValueKind.Undefined && owner.WindowElapsed(old) {
                continue
            }
            RejectEdit(if persistedField { "required-persisted-field-removed" } else { "field-made-optional" },
                Path(Path(path, "properties"), key), experimental, oldRule, newRule)
        }
    }

    private func RequiredRuleIsExperimental(before JsonElement, after JsonElement, key string, inherited bool) bool {
        let l = DirectPropertyRule(before, key)
        let r = DirectPropertyRule(after, key)
        if l.ValueKind == JsonValueKind.Undefined && r.ValueKind == JsonValueKind.Undefined {
            return inherited
        }
        return IsWholeNodeExperimental(l, r, inherited)
    }

    // Pattern-bearing objects are opaque: CompareSchema protects all their
    // pattern and extra-property rules in both revisions without guessing matches.
    private func DirectPropertyRule(node JsonElement, key string) JsonElement {
        let property = Field(Field(node, "properties"), key)
        return if property.ValueKind == JsonValueKind.Undefined { Field(node, "additionalProperties") } else { property }
    }

    private func IsDualWrite(old JsonElement, retained JsonElement, oldFields JsonElement, newFields JsonElement,
                             required HashSet[string], claimed HashSet[string]) bool {
        if Field(retained, "deprecated").ValueKind != JsonValueKind.True ||
           !SameWireShape(old, retained) || newFields.ValueKind != JsonValueKind.Object {
            return false
        }
        let explicitTarget = Text(retained, "x-replaced-by")
        let matches = newFields.EnumerateObject().Where(entry ->
            (explicitTarget == "" || explicitTarget == entry.Name) && !required.Contains(entry.Name) &&
            !claimed.Contains(entry.Name) && Field(oldFields, entry.Name).ValueKind == JsonValueKind.Undefined &&
            SameWireShape(old, entry.Value)).ToArray()
        return matches.Length == 1 && claimed.Add(matches[0].Name)
    }

    private func SameWireShape(before JsonElement, after JsonElement) bool {
        // A rename must not depend on scope-sensitive aliases, compositions, or unproved equivalences.
        if before.ValueKind != JsonValueKind.Object || after.ValueKind != JsonValueKind.Object ||
           !DirectShape(before) || !DirectShape(after) {
            return false
        }
        return ChangedKeys(before, after).All(key -> SchemaDiffEngine.IsAnnotation(key))
    }

    private func DirectShape(node JsonElement) bool {
        if node.ValueKind != JsonValueKind.Object {
            return false
        }
        return node.EnumerateObject().All(entry -> {
            if entry.Name == "properties" && entry.Value.ValueKind == JsonValueKind.Object {
                return entry.Value.EnumerateObject().All(p -> DirectShape(p.Value))
            }
            return IsScalarKeyword(entry.Name) || SchemaDiffEngine.IsAnnotation(entry.Name) ||
                (entry.Name is "required" or "additionalProperties") &&
                entry.Value.ValueKind != JsonValueKind.Object
        })
    }

    private func IsExperimental(before JsonElement, after JsonElement, inherited bool) bool ->
        !baseUses.Stable(before) && !candUses.Stable(after) &&
        (before.ValueKind == JsonValueKind.Undefined || SchemaDiffEngine.Experimental(before, inherited)) &&
        (after.ValueKind == JsonValueKind.Undefined || SchemaDiffEngine.Experimental(after, inherited))

    private func IsWholeNodeExperimental(before JsonElement, after JsonElement, inherited bool) bool ->
        IsExperimental(before, after, inherited) && !baseUses.HasStableUse(before) && !candUses.HasStableUse(after)

    private func Reject(kind string, path string, experimental bool) {
        owner.Report(kind, file, path, experimental, persisted, "Change is not proven backward-compatible.")
    }

    private func PersistedEdit(before JsonElement, after JsonElement) bool ->
        persisted || baseUses.HasPersistedUse(before) || candUses.HasPersistedUse(after) ||
        (guardEventWaivers && (baseUses.IsReferenced(before) || candUses.IsReferenced(after) ||
            baseUses.HasReferenceInto(before) || candUses.HasReferenceInto(after)))

    private func RejectEdit(kind string, path string, experimental bool, before JsonElement, after JsonElement) {
        owner.Report(kind, file, path, experimental, PersistedEdit(before, after), "Change is not proven backward-compatible.")
    }

    private func CanRemoveGroup(node JsonElement) bool ->
        if IsMethod(node) { owner.WindowElapsed(node) } else { node.EnumerateObject().All(p -> CanRemoveGroup(p.Value)) }

    shared {
        internal func ExperimentalEvent(node JsonElement) bool ->
            Text(node, "stability") == "experimental" || Text(node, "visibility") == "internal"

        private func Requires(node JsonElement, name string) bool ->
            StringSet(Field(node, "required"))?.Contains(name) == true

        internal func DirectlyPinned(branch JsonElement) bool ->
            Requires(branch, "ephemeral") &&
            Field(Field(Field(branch, "properties"), "ephemeral"), "const").ValueKind == JsonValueKind.True

        private func EventBranchTag(branch JsonElement) string ->
            Text(Field(Field(branch, "properties"), "type"), "const")

        internal func TaggedBranches(container JsonElement) Dictionary[string, JsonElement]? {
            let alternatives = Field(container, "oneOf")
            if alternatives.ValueKind != JsonValueKind.Array || alternatives.GetArrayLength() == 0 {
                return nil
            }
            let branches = Dictionary[string, JsonElement](StringComparer.Ordinal)
            for branch in alternatives.EnumerateArray() {
                let tag = EventBranchTag(branch)
                if (Text(branch, "type") != "object" && Text(container, "type") != "object") ||
                   (!Requires(branch, "type") && !Requires(container, "type")) ||
                   tag == "" || !branches.TryAdd(tag, branch) {
                    return nil
                }
            }
            return branches
        }

        private func Same(l JsonElement, r JsonElement) bool -> SchemaDiffEngine.Same(l, r)
        private func Path(parent string, key string) string -> "$parent/${SchemaRules.Escape(key)}"
        private func IsSchema(node JsonElement) bool -> node.ValueKind == JsonValueKind.Object || SchemaRules.IsBoolean(node)
        private func IsMap(node JsonElement) bool -> node.ValueKind is JsonValueKind.Object or JsonValueKind.Undefined
        private func IsMethod(node JsonElement) bool -> Text(node, "rpcMethod") != ""
        private func IsMethodTree(node JsonElement) bool ->
            node.ValueKind == JsonValueKind.Object && (IsMethod(node) || node.EnumerateObject().All(p -> IsMethodTree(p.Value)))
        private func AllMethodsExperimental(node JsonElement) bool ->
            if IsMethod(node) { Text(node, "stability") == "experimental" } else {
                node.GetPropertyCount() > 0 && node.EnumerateObject().All(p -> AllMethodsExperimental(p.Value))
            }
        private func HasReference(node JsonElement) bool -> node.EnumerateObject().Any(p -> SchemaDiffEngine.IsRef(p.Name))
        private func Keys(node JsonElement) []string ->
            if node.ValueKind == JsonValueKind.Object {
                node.EnumerateObject().Select(p -> p.Name).ToArray()
            } else { Array.Empty[string]() }
        private func ChangedKeys(l JsonElement, r JsonElement) []string ->
            Keys(l).Union(Keys(r), StringComparer.Ordinal).Where(key -> !Same(Field(l, key), Field(r, key)))
                .Order(StringComparer.Ordinal).ToArray()

        private func IsSimpleObject(node JsonElement, rootGroups HashSet[string]?, eventDeclaration bool) bool {
            let type = Field(node, "type")
            let types = StringSet(type)
            let objectShape = Text(node, "type") == "object" || (types != nil && types.Contains("object") &&
                types.All(t -> t is "object" or "null")) || (rootGroups != nil && type.ValueKind == JsonValueKind.Undefined)
            let required = Field(node, "required")
            return objectShape && (required.ValueKind == JsonValueKind.Undefined || StringSet(required) != nil) &&
                node.EnumerateObject().All(p -> SchemaDiffEngine.IsAnnotation(p.Name) ||
                    (eventDeclaration && (p.Name is "visibility" or "stability")) ||
                    (eventDeclaration && (p.Name is "if" or "then" or "else") && VersionedEventArray(node) != nil) ||
                    (p.Name is "type" or "properties" or "required" or "additionalProperties" or "definitions" or "$$defs" or
                        "x-stability" or "$$schema" or "$$id" or "$$anchor") ||
                    (rootGroups != nil && (rootGroups.Contains(p.Name) || p.Name == "events")))
        }

        private func IsScalarKeyword(key string) bool ->
            key is "type" or "enum" or "minimum" or "maximum" or "exclusiveMinimum" or "exclusiveMaximum" or "minLength" or "maxLength" or "format"

        private func IsSimpleScalar(node JsonElement) bool {
            let types = ScalarTypes(Field(node, "type"))
            return types != nil && node.EnumerateObject().All(p -> SchemaDiffEngine.IsAnnotation(p.Name) ||
                IsScalarKeyword(p.Name) || p.Name == "x-stability")
        }

        private func ScalarTypes(node JsonElement) HashSet[string]? {
            let types = if node.ValueKind == JsonValueKind.String {
                HashSet[string](StringComparer.Ordinal){node.GetString()!!}
            } else { StringSet(node) }
            if types == nil || types.Count == 0 || !types.All(t -> t is "null" or "string" or "boolean" or "number" or "integer") {
                return nil
            }
            return types
        }

        private func StringSet(node JsonElement) HashSet[string]? {
            if node.ValueKind != JsonValueKind.Array {
                return nil
            }
            let result = HashSet[string](StringComparer.Ordinal)
            for entry in node.EnumerateArray() {
                if entry.ValueKind != JsonValueKind.String || !result.Add(entry.GetString()!!) {
                    return nil
                }
            }
            return result
        }

        private func ProvesScalarInclusion(key string, narrower JsonElement, wider JsonElement) bool {
            if key == "type" {
                let a = ScalarTypes(narrower)
                let b = ScalarTypes(wider)
                return a != nil && b != nil && a.IsSubsetOf(b)
            }
            if key == "enum" {
                if narrower.ValueKind != JsonValueKind.Array {
                    return false
                }
                let items = narrower.EnumerateArray().ToArray()
                let scalar = items.Length > 0 && items.All(v -> v.ValueKind is JsonValueKind.String or
                    JsonValueKind.Number or JsonValueKind.True or JsonValueKind.False or JsonValueKind.Null)
                return scalar && (wider.ValueKind == JsonValueKind.Undefined ||
                    (wider.ValueKind == JsonValueKind.Array && items.All(v -> wider.EnumerateArray().Any(w -> Same(v, w)))))
            }
            let lower = key is "minimum" or "exclusiveMinimum" or "minLength"
            let upper = key is "maximum" or "exclusiveMaximum" or "maxLength"
            if !lower && !upper {
                return false
            }
            if narrower.ValueKind != JsonValueKind.Number || !narrower.TryGetInt64(out let aBound) {
                return false
            }
            return wider.ValueKind == JsonValueKind.Undefined ||
                (wider.ValueKind == JsonValueKind.Number && wider.TryGetInt64(out let bBound) &&
                    (if lower { aBound >= bBound } else { aBound <= bBound }))
        }
    }
}
