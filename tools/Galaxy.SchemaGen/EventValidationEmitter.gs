package Galaxy.Tools.SchemaGen

import System
import System.Collections.Generic
import System.Globalization
import System.IO
import System.Linq
import System.Text.Json

// Generates NativeAOT-safe, reflection-free per-type payload checks matching 03 §10.2.
internal class EventValidationEmitter {
    private let references ApiReferences
    private let source Source = Source()
    private let queued Dictionary[(JsonElement, JsonElement?, string, string, bool, bool), string] = Dictionary[(JsonElement, JsonElement?, string, string, bool, bool), string]()
    private let pendingNodes Queue[(string, JsonElement, JsonElement?, string, SortedSet[string], bool, bool)] = Queue[(string, JsonElement, JsonElement?, string, SortedSet[string], bool, bool)]()
    private let exactNumbers List[string] = List[string]()
    private var nextNodeId int32 = 0
    private var activeAnchor JsonElement? = nil
    private var strictOptionals bool = false

    internal init(references ApiReferences) {
        this.references = references
        source.Line("import System")
        source.Line("import System.Collections.Generic")
        source.Line("import System.Globalization")
        source.Line("import System.Text.Json\n")
    }

    internal func Emit(allCases SortedDictionary[string, PublicEventCase], completionWriter JsonElement) string {
        let names = Dictionary[string, string](StringComparer.Ordinal)
        let publicNames = Dictionary[string, string](StringComparer.Ordinal)
        let hasCompletionWriter = allCases.ContainsKey("tool.execution_complete") && completionWriter.ValueKind == JsonValueKind.Object
        let tagsByName = Dictionary[string, string](StringComparer.Ordinal)
        for tag, found in allCases {
            let name = "ValidateEvent_${Identifier(tag)}"
            if tagsByName.TryGetValue(name, out let other) {
                throw InvalidDataException("Event types '$other' and '$tag' generate the same validator '$name'.")
            }
            tagsByName.Add(name, tag)
            names.Add(tag, name)
            let properties = Field(found.Payload, "properties")
            if properties.ValueKind == JsonValueKind.Object &&
               properties.EnumerateObject().Any(prop -> Field(prop.Value, "x-public-items").ValueKind != JsonValueKind.Undefined) {
                publicNames.Add(tag, "ValidatePublicEvent_${Identifier(tag)}")
            }
        }
        source.Line("public shared class SessionEventRecordValidator {")

        if allCases.Count > 0 {
            source.Line("    public func IsKnownType(tag string) bool {")
            source.Line("        return switch tag {")
            for tag, _ in allCases {
                source.Line("            case ${Quote(tag)}: true")
            }
            source.Line("            default: false")
            source.Line("        }")
            source.Line("    }\n")
        } else {
            source.Line("    public func IsKnownType(tag string) bool -> false\n")
        }

        source.Line("    public func ValidatePayload(tag string, data JsonElement) SessionEventValidationResult ->")
        source.Line("        Validate(tag, data, publicDelivery: false, writer: false)\n")
        source.Line("    public func ValidatePublicPayload(tag string, data JsonElement) SessionEventValidationResult ->")
        source.Line("        Validate(tag, data, publicDelivery: true, writer: false)\n")
        source.Line("    internal func ValidateWriterPayload(tag string, data JsonElement) SessionEventValidationResult ->")
        source.Line("        Validate(tag, data, publicDelivery: false, writer: true)\n")
        source.Line("    private func Validate(tag string, data JsonElement, publicDelivery bool, writer bool) SessionEventValidationResult {")
        source.Line("        if IsKnownType(tag) && ContractValidation.HasDuplicateMembers(data, ContractWire.EventNestingLimit) {")
        source.Line("            return SessionEventValidationResult(SessionEventPayloadStatus.Invalid, \"Duplicate object member in event payload.\")")
        source.Line("        }")
        source.Line("        try {")
        source.Line("            return ValidatePayloadCore(tag, data, publicDelivery, writer)")
        source.Line("        } catch (InvalidOperationException) {")
        source.Line("            let raw = data.GetRawText()")
        source.Line("            if raw.IndexOf(\"\\\\u\", StringComparison.Ordinal) >= 0 {")
        source.Line("                let sanitized = ContractWire.SanitizeLoneSurrogates(raw)")
        source.Line("                if sanitized != raw {")
        source.Line("                    try {")
        source.Line("                        using let doc = JsonDocument.Parse(sanitized, JsonDocumentOptions{MaxDepth: ContractWire.EventNestingLimit})")
        source.Line("                        return ValidatePayloadCore(tag, doc.RootElement, publicDelivery, writer)")
        source.Line("                    } catch (InvalidOperationException) { }")
        source.Line("                }")
        source.Line("            }")
        source.Line("            return SessionEventValidationResult(SessionEventPayloadStatus.Invalid, \"Invalid string encoding in event payload.\")")
        source.Line("        }")
        source.Line("    }\n")

        source.Line("    private func ValidatePayloadCore(tag string, data JsonElement, publicDelivery bool, writer bool) SessionEventValidationResult {")
        EmitLegacyContextTierCheck(allCases)
        if hasCompletionWriter {
            source.Line("        if writer && tag == \"tool.execution_complete\" && data.ValueKind == JsonValueKind.Object &&")
            source.Line("           data.TryGetProperty(\"result\", out let result) && result.ValueKind != JsonValueKind.Null {")
            source.Line("            if let error = ValidateToolExecutionCompleteWriterResult(result, \"data.result\") { return Wrap(error) }")
            source.Line("        }")
        }
        if allCases.Count > 0 {
            source.Line("        return switch tag {")
            for tag, _ in allCases {
                let fn = names[tag]
                if publicNames.TryGetValue(tag, out let publicFn) {
                    source.Line("            case ${Quote(tag)}: Wrap(if publicDelivery { $publicFn(data, \"data\") } else { $fn(data, \"data\") })")
                } else {
                    source.Line("            case ${Quote(tag)}: Wrap($fn(data, \"data\"))")
                }
            }
            source.Line("            default: SessionEventValidationResult(SessionEventPayloadStatus.UnknownType, nil)")
            source.Line("        }")
        } else {
            source.Line("        return SessionEventValidationResult(SessionEventPayloadStatus.UnknownType, nil)")
        }
        source.Line("    }\n")

        source.Line("    private func Wrap(error string?) SessionEventValidationResult {")
        source.Line("        if error == nil { return SessionEventValidationResult(SessionEventPayloadStatus.Valid, nil) }")
        source.Line("        return SessionEventValidationResult(SessionEventPayloadStatus.Invalid, error)")
        source.Line("    }\n")

        for tag, found in allCases {
            let name = names[tag]
            EmitPayloadValidator(name, found, publicItems: false)
            if publicNames.TryGetValue(tag, out let publicFn) {
                EmitPayloadValidator(publicFn, found, publicItems: true)
            }
        }

        EmitQueuedValidators()
        if hasCompletionWriter {
            let required = SortedSet[string](StringComparer.Ordinal)
            CollectRequired(completionWriter, nil, required)
            EmitValidator("ValidateToolExecutionCompleteWriterResult", completionWriter, nil, "", required, publicItems: false, strict: true)
            EmitQueuedValidators()
        }
        for i in 0 ... exactNumbers.Count {
            source.Line("    private let ExactNumber_$i JsonElement = JsonElement.Parse(${Quote(exactNumbers[i])})")
        }

        source.Line("}")
        return source.Finish()
    }

    private func EmitQueuedValidators() {
        while pendingNodes.TryDequeue(out let next) {
            EmitValidator(next.Item1, next.Item2, next.Item3, next.Item4, next.Item5, next.Item6, next.Item7)
        }
    }

    private func EmitPayloadValidator(name string, found PublicEventCase, publicItems bool) {
        let required = SortedSet[string](StringComparer.Ordinal)
        if let parts = found.Declarations {
            for (schema, _, anchor) in parts { CollectRequired(schema, anchor, required) }
            source.Line("    private func $name(value JsonElement, path string) string? {")
            for (schema, _, anchor) in parts {
                activeAnchor = anchor
                let sub = QueueNode(schema, inheritedRequired: required, publicItems: publicItems)
                source.Line("        if let err = $sub(value, path) { return err }")
            }
            source.Line("        return nil\n    }\n")
        } else {
            CollectRequired(found.Payload, found.Anchor, required)
            EmitValidator(name, found.Payload, found.Anchor, EffectiveNumericRepresentation(found.Payload, found.Anchor), required, publicItems)
        }
    }

    private func EmitLegacyContextTierCheck(allCases SortedDictionary[string, PublicEventCase]) {
        let tags = List[string]()
        for tag in []string{"session.start", "session.resume"} {
            if allCases.TryGetValue(tag, out let found) {
                let shape = ObjectShape(references, found.Payload, found.Anchor, unconditionalOnly: true, opaqueRaw: true)
                if shape.Fields.TryGetValue("contextTier", out let tier) {
                    let (branch, anchor) = ValueBranch(references, tier, shape.Anchors.GetValueOrDefault("contextTier"))
                    if IsRawJson(ResolveSchema(references, branch, anchor)) {
                        tags.Add("tag == ${Quote(tag)}")
                    }
                }
            }
        }
        if tags.Count == 0 { return }
        // The lifecycle DTOs expose legacy JsonElement members, but the log contract still has a closed enum.
        source.Line("        if (${string.Join(" || ", tags)}) && data.ValueKind == JsonValueKind.Object &&")
        source.Line("           data.TryGetProperty(\"contextTier\", out let tier) && tier.ValueKind != JsonValueKind.Null &&")
        source.Line("           !(ContractValidation.ReadString(tier) is \"default\" or \"long_context\") {")
        source.Line("            return Wrap(\"Invalid enum value at 'data.contextTier'.\")")
        source.Line("        }")
    }

    private func EffectiveNumericRepresentation(schema JsonElement, anchor JsonElement?, wire string = "") string {
        if IsRawJson(schema) { return "" }
        let aliases = EventSites(references, schema, anchor, opaqueRaw: true, requireReferences: false)
        if aliases.Any(site -> !IsRawJson(site.Item1) && ReferenceKeyword(site.Item1) != "" &&
                              TryTarget(references, site.Item1, ReferenceKeyword(site.Item1), site.Item2) == nil) {
            return ""
        }
        let (branch, branchAnchor) = ValueBranch(references, schema, anchor)
        return if IsRawJson(ResolveSchema(references, branch, branchAnchor)) { "" }
               else { NumericRepresentation(references, schema, anchor, branch, branchAnchor, wire) }
    }

    // Only unconditional same-instance constraints affect whether null means omission.
    private func CollectRequired(schema JsonElement, anchor JsonElement?, names SortedSet[string]) {
        let visited = HashSet[(JsonElement, JsonElement?)]()
        let pending = Stack[(JsonElement, JsonElement?)]()
        pending.Push((schema, anchor))
        while pending.TryPop(out let node) {
            let (current, inheritedAnchor) = node
            if IsRawJson(current) { continue }
            let active = references.UpdateDynamicAnchor(current, inheritedAnchor)
            if !visited.Add((current, active)) { continue }
            let required = Field(current, "required")
            if required.ValueKind == JsonValueKind.Array {
                for item in required.EnumerateArray() { let _ = names.Add(item.GetString()!!) }
            }
            for keyword in []string{"$$ref", "$$recursiveRef"} {
                if let target = TryTarget(references, current, keyword, active) { pending.Push((target, active)) }
            }
            let parts = Field(current, "allOf")
            if parts.ValueKind == JsonValueKind.Array {
                for part in parts.EnumerateArray() { pending.Push((part, active)) }
            }
        }
    }

    private func QueueNode(schema JsonElement, representation string = "", inheritedRequired SortedSet[string]? = nil,
                           publicItems bool = false) string {
        let anchor = references.UpdateDynamicAnchor(schema, activeAnchor)
        let effective = if representation == "" { EffectiveNumericRepresentation(schema, anchor) } else { representation }
        let required = SortedSet[string](StringComparer.Ordinal)
        if inheritedRequired != nil { required.UnionWith(inheritedRequired) }
        CollectRequired(schema, anchor, required)
        let encoded = List[string]()
        for name in required { encoded.Add(Quote(name)) }
        let key = (schema, anchor, effective, string.Join(",", encoded), publicItems, strictOptionals)
        if queued.TryGetValue(key, out let existing) {
            return existing
        }
        let id = nextNodeId
        nextNodeId++
        let name = "ValidateNode_${id.ToString(CultureInfo.InvariantCulture)}"
        queued.Add(key, name)
        pendingNodes.Enqueue((name, schema, anchor, effective, required, publicItems, strictOptionals))
        return name
    }

    private func EmitValidator(funcName string, schema JsonElement, anchor JsonElement?, representation string,
                               required SortedSet[string], publicItems bool, strict bool = false) {
        strictOptionals = strict
        activeAnchor = references.UpdateDynamicAnchor(schema, anchor)
        source.Line("    private func $funcName(value JsonElement, path string) string? {")
        if schema.ValueKind == JsonValueKind.True || IsRawJson(schema) {
            source.Line("        return nil")
            source.Line("    }\n")
            return
        }
        if schema.ValueKind == JsonValueKind.False {
            source.Line("        return \"Value is disallowed at '\" + path + \"'.\"")
            source.Line("    }\n")
            return
        }
        if schema.ValueKind != JsonValueKind.Object {
            source.Line("        return nil")
            source.Line("    }\n")
            return
        }
        for keyword in []string{"$$ref", "$$recursiveRef"} {
            if let target = TryTarget(references, schema, keyword, activeAnchor) {
                let refFn = QueueNode(target, representation, required)
                source.Line("        if let err = $refFn(value, path) { return err }")
            }
        }

        let allOf = Field(schema, "allOf")
        if allOf.ValueKind == JsonValueKind.Array {
            for part in allOf.EnumerateArray() {
                let sub = QueueNode(part, representation, required)
                source.Line("        if let err = $sub(value, path) { return err }")
            }
        }

        let oneOfBranches = Field(schema, "oneOf")
        if oneOfBranches.ValueKind == JsonValueKind.Array && oneOfBranches.GetArrayLength() > 0 {
            source.Line("        var oneOfMatches = 0")
            for branch in oneOfBranches.EnumerateArray() {
                let sub = QueueNode(branch, representation, required)
                source.Line("        if $sub(value, path) == nil { oneOfMatches++ }")
            }
            source.Line("        if oneOfMatches != 1 {")
            source.Line("            return \"Value at '\" + path + \"' must match exactly one schema alternative (matched \" + oneOfMatches.ToString(CultureInfo.InvariantCulture) + \").\"")
            source.Line("        }")
        }

        let anyOfBranches = Field(schema, "anyOf")
        if anyOfBranches.ValueKind == JsonValueKind.Array && anyOfBranches.GetArrayLength() > 0 {
            let checks = List[string]()
            for branch in anyOfBranches.EnumerateArray() {
                let sub = QueueNode(branch, representation, required)
                checks.Add("$sub(value, path) != nil")
            }
            source.Line("        if ${string.Join(" && ", checks)} {")
            source.Line("            return \"Value at '\" + path + \"' does not match any permitted schema alternative.\"")
            source.Line("        }")
        }

        EmitTypeCheck(schema, representation)
        if strictOptionals && Field(schema, "pattern").ValueKind == JsonValueKind.String {
            let pattern = Quote(Text(schema, "pattern"))
            source.Line("        if value.ValueKind == JsonValueKind.String &&")
            source.Line("           !System.Text.RegularExpressions.Regex.IsMatch(ContractValidation.ReadString(value) ?? \"\", $pattern) {")
            source.Line("            return \"Unexpected string at '\" + path + \"'.\"")
            source.Line("        }")
        }
        if Text(schema, "format") == "date-time" {
            source.Line("        if !ContractValidation.IsDateTime(value) { return \"Expected RFC 3339 date-time at '\" + path + \"'.\" }")
        }
        EmitConstCheck(schema)
        if let exact = ExactNumericBound(schema) {
            var index = exactNumbers.IndexOf(exact)
            if index < 0 {
                index = exactNumbers.Count
                exactNumbers.Add(exact)
            }
            source.Line("        if value.ValueKind == JsonValueKind.Number && !JsonElement.DeepEquals(value, ExactNumber_$index) { return \"Unexpected numeric value at '\" + path + \"'.\" }")
        }
        EmitClosedEnumCheck(schema)
        EmitStringLengthChecks(schema)
        if let forbidden = ForbiddenRequiredMembers(schema) {
            let present = string.Join(" && ", forbidden.Select(name -> "value.TryGetProperty(${Quote(name)}, out _)"))
            source.Line("        if value.ValueKind == JsonValueKind.Object && $present { return \"Mutually exclusive members at '\" + path + \"'.\" }")
        }
        if let constraint = ConditionalStringMember(schema) {
            let key = Quote(constraint.Discriminator)
            let tag = Quote(constraint.Tag)
            let member = Quote(constraint.Member)
            source.Line("        if value.ValueKind == JsonValueKind.Object && value.TryGetProperty($key, out let discriminator) &&")
            source.Line("           discriminator.ValueKind == JsonValueKind.String && discriminator.ValueEquals($tag) &&")
            source.Line("           (!value.TryGetProperty($member, out let conditionalMember) || conditionalMember.ValueKind != JsonValueKind.String) {")
            source.Line("            return \"Expected string at '\" + path + \".\" + $member + \"' for \" + $tag + \".\"")
            source.Line("        }")
        }
        let version = VersionedEventArray(schema)
        if version != nil {
            let check = QueueNode(version.VersionSchema)
            source.Line("        if value.ValueKind == JsonValueKind.Object && (${HasEventVersion(version)}) {")
            if let member = version.AdditionalMember {
                for marker in []string{version.Member, member} {
                    let name = Quote(marker)
                    let local = "version_" + marker
                    source.Line("            if value.TryGetProperty($name, out let $local) && $local.ValueKind == JsonValueKind.Null {")
                    source.Line("                return \"Expected integer at '\" + path + \".\" + $name + \"'.\"")
                    source.Line("            }")
                }
            }
            source.Line("            if let err = $check(value, path) { return err }")
            source.Line("        }")
        }
        EmitObjectChecks(schema, required, publicItems, version)
        let deliveryItems = Field(schema, "x-public-items")
        let publicItemSchema = if publicItems && deliveryItems.ValueKind == JsonValueKind.String {
            references.Resolve(schema, deliveryItems)
        } else { nil }
        EmitArrayChecks(publicItemSchema ?? Field(schema, "items"))

        source.Line("        return nil")
        source.Line("    }\n")
    }

    private func HasEventVersion(version EventArrayVersion) string {
        let prior = "value.TryGetProperty(${Quote(version.Member)}, out _)"
        return if let next = version.AdditionalMember {
            "$prior || value.TryGetProperty(${Quote(next)}, out _)"
        } else { prior }
    }

    private func ExactNumericBound(schema JsonElement) string? {
        let minimum = Field(schema, "minimum")
        let maximum = Field(schema, "maximum")
        return if minimum.ValueKind == JsonValueKind.Number && maximum.ValueKind == JsonValueKind.Number &&
                  JsonElement.DeepEquals(minimum, maximum) { minimum.GetRawText() } else { nil }
    }

    private func EmitTypeCheck(schema JsonElement, representation string) {
        let typeProp = Field(schema, "type")
        if typeProp.ValueKind == JsonValueKind.String {
            let expected = typeProp.GetString()!!
            let check = TypePredicate(expected, "value", representation)
            if check != "" {
                source.Line("        if !($check) { return \"Expected $expected at '\" + path + \"'.\" }")
            }
            return
        }
        if typeProp.ValueKind == JsonValueKind.Array && typeProp.GetArrayLength() > 0 {
            let preds = List[string]()
            let names = List[string]()
            for item in typeProp.EnumerateArray() {
                if item.ValueKind == JsonValueKind.String {
                    let t = item.GetString()!!
                    let pred = TypePredicate(t, "value", representation)
                    if pred != "" {
                        preds.Add("($pred)")
                        names.Add(t)
                    }
                }
            }
            if preds.Count > 0 {
                source.Line("        if !(${string.Join(" || ", preds)}) { return \"Expected ${string.Join(" or ", names)} at '\" + path + \"'.\" }")
            }
        }
    }

    private func TypePredicate(schemaType string, expr string, representation string) string {
        return switch schemaType {
            case "object": "$expr.ValueKind == JsonValueKind.Object"
            case "array": "$expr.ValueKind == JsonValueKind.Array"
            case "string": "$expr.ValueKind == JsonValueKind.String"
            case "integer" or "number": switch representation {
                case "uint64": "ContractValidation.IsUInt64($expr)"
                case "int64": "ContractValidation.IsInt64($expr)"
                case "decimal": if schemaType == "integer" { "$expr.ValueKind == JsonValueKind.Number && ContractValidation.TryIntegralDecimal($expr, out _)" }
                                else { "$expr.ValueKind == JsonValueKind.Number && $expr.TryGetDecimal(out _)" }
                default: if schemaType == "integer" { "ContractValidation.IsInt64($expr)" } else { "$expr.ValueKind == JsonValueKind.Number" }
            }
            case "boolean": "ContractValidation.IsBoolean($expr)"
            case "null": "$expr.ValueKind == JsonValueKind.Null"
            default: ""
        }
    }

    private func EmitConstCheck(schema JsonElement) {
        let constant = Field(schema, "const")
        if constant.ValueKind == JsonValueKind.Undefined {
            return
        }
        let cond = LiteralPredicate(constant, "value")
        if cond != "" {
            source.Line("        if !($cond) { return \"Unexpected constant value at '\" + path + \"'.\" }")
        }
    }

    private func EmitClosedEnumCheck(schema JsonElement) {
        let values = Field(schema, "enum")
        if values.ValueKind != JsonValueKind.Array || values.GetArrayLength() == 0 {
            return
        }
        let preds = List[string]()
        for item in values.EnumerateArray() {
            let pred = LiteralPredicate(item, "value")
            if pred != "" {
                preds.Add("($pred)")
            }
        }
        if preds.Count > 0 {
            source.Line("        if !(${string.Join(" || ", preds)}) { return \"Invalid enum value at '\" + path + \"'.\" }")
        }
    }

    private func LiteralPredicate(literal JsonElement, expr string) string {
        return switch literal.ValueKind {
            case JsonValueKind.String: "ContractValidation.ReadString($expr) == ${Quote(literal.GetString()!!)}"
            case JsonValueKind.True: "$expr.ValueKind == JsonValueKind.True"
            case JsonValueKind.False: "$expr.ValueKind == JsonValueKind.False"
            case JsonValueKind.Null: "$expr.ValueKind == JsonValueKind.Null"
            case JsonValueKind.Number: "$expr.ValueKind == JsonValueKind.Number && $expr.GetDouble() == ${literal.GetDouble().ToString("R", CultureInfo.InvariantCulture)}"
            default: ""
        }
    }

    private func EmitStringLengthChecks(schema JsonElement) {
        let minLen = Field(schema, "minLength")
        let maxLen = Field(schema, "maxLength")
        let min = if minLen.ValueKind == JsonValueKind.Number && minLen.TryGetInt32(out let lower) { lower } else { 0 }
        let max = if maxLen.ValueKind == JsonValueKind.Number && maxLen.TryGetInt32(out let upper) { upper } else { -1 }
        if min <= 0 && max < 0 { return }
        source.Line("        if value.ValueKind == JsonValueKind.String {")
        source.Line("            guard let text = ContractValidation.ReadString(value) else { return \"Invalid string at '\" + path + \"'.\" }")
        source.Line("            let length = ContractValidation.CodePointLength(text)")
        if min > 0 {
            let n = min.ToString(CultureInfo.InvariantCulture)
            source.Line("            if length < $n { return \"String shorter than $n at '\" + path + \"'.\" }")
        }
        if max >= 0 {
            let n = max.ToString(CultureInfo.InvariantCulture)
            source.Line("            if length > $n { return \"String longer than $n at '\" + path + \"'.\" }")
        }
        source.Line("        }")
    }

    private func EmitObjectChecks(schema JsonElement, effectiveRequired SortedSet[string], publicItems bool, version EventArrayVersion?) {
        let requiredArr = Field(schema, "required")
        let propsObj = Field(schema, "properties")
        let addProps = Field(schema, "additionalProperties")

        let hasRequired = requiredArr.ValueKind == JsonValueKind.Array && requiredArr.GetArrayLength() > 0
        let hasProps = propsObj.ValueKind == JsonValueKind.Object && propsObj.GetPropertyCount() > 0
        let hasTypedAdd = addProps.ValueKind == JsonValueKind.Object && !IsRawJson(addProps)

        if !hasRequired && !hasProps && !hasTypedAdd {
            return
        }

        let requiredSet = HashSet[string](StringComparer.Ordinal)
        let requiredList = List[string]()
        if hasRequired {
            for item in requiredArr.EnumerateArray() {
                let name = item.GetString()!!
                if requiredSet.Add(name) {
                    requiredList.Add(name)
                }
            }
        }

        let propMap = Dictionary[string, JsonElement](StringComparer.Ordinal)
        let propOrder = List[string]()
        if hasProps {
            for prop in propsObj.EnumerateObject() {
                propMap[prop.Name] = prop.Value
                if !IsRawJson(prop.Value) { propOrder.Add(prop.Name) }
            }
        }

        source.Line("        if value.ValueKind == JsonValueKind.Object {")
        var propVar = 0

        for req in requiredList {
            let v = "req_${propVar.ToString(CultureInfo.InvariantCulture)}"
            propVar++
            source.Line("            if !value.TryGetProperty(${Quote(req)}, out let $v) {")
            source.Line("                return \"Missing required field '\" + path + \".\" + ${Quote(req)} + \"'.\"")
            source.Line("            }")
            if propMap.TryGetValue(req, out let propSchema) {
                EmitPropertyCheck(v, "path + \".\" + ${Quote(req)}", req, propSchema, "            ", publicItems, version)
            }
        }

        for opt in propOrder {
            if requiredSet.Contains(opt) {
                continue
            }
            let propSchema = propMap[opt]
            let v = "opt_${propVar.ToString(CultureInfo.InvariantCulture)}"
            propVar++
            // Per 03 §10.2, explicit null for an optional field is treated as absent.
            let nonNull = if strictOptionals || effectiveRequired.Contains(opt) { "" } else { " && $v.ValueKind != JsonValueKind.Null" }
            source.Line("            if value.TryGetProperty(${Quote(opt)}, out let $v)$nonNull {")
            EmitPropertyCheck(v, "path + \".\" + ${Quote(opt)}", opt, propSchema, "                ", publicItems, version)
            source.Line("            }")
        }

        if hasTypedAdd {
            let addSub = QueueNode(addProps)
            source.Line("            let keys = HashSet[string](StringComparer.Ordinal)")
            source.Line("            for entry in value.EnumerateObject() {")
            source.Line("                let name = entry.Name")
            source.Line("                if !keys.Add(name) { return \"Duplicate map key at '\" + path + \"'.\" }")
            if propOrder.Count > 0 {
                let guards = List[string]()
                for known in propOrder {
                    guards.Add("name == ${Quote(known)}")
                }
                source.Line("                if ${string.Join(" || ", guards)} { continue }")
            }
            source.Line("                if let err = $addSub(entry.Value, path + \".\" + name) { return err }")
            source.Line("            }")
        }

        source.Line("        }")
    }

    private func EmitPropertyCheck(valueVar string, pathExpr string, wire string, propSchema JsonElement, indent string,
                                    publicItems bool, version EventArrayVersion?) {
        if IsRawJson(propSchema) || (propSchema.ValueKind == JsonValueKind.Object && propSchema.GetPropertyCount() == 0) {
            return
        }
        let representation = EffectiveNumericRepresentation(propSchema, activeAnchor, wire)
        // Inline simple leaf primitive checks for concise, fast NativeAOT code.
        if propSchema.ValueKind == JsonValueKind.Object &&
           Text(propSchema, "$$ref") == "" &&
           Text(propSchema, "$$recursiveRef") == "" &&
           Field(propSchema, "allOf").ValueKind == JsonValueKind.Undefined &&
           Field(propSchema, "oneOf").ValueKind == JsonValueKind.Undefined &&
           Field(propSchema, "anyOf").ValueKind == JsonValueKind.Undefined &&
           Field(propSchema, "enum").ValueKind == JsonValueKind.Undefined &&
           Field(propSchema, "const").ValueKind == JsonValueKind.Undefined &&
           Field(propSchema, "minLength").ValueKind == JsonValueKind.Undefined &&
           Field(propSchema, "maxLength").ValueKind == JsonValueKind.Undefined &&
           (!strictOptionals || Field(propSchema, "pattern").ValueKind == JsonValueKind.Undefined) &&
           ExactNumericBound(propSchema) == nil &&
           Field(propSchema, "properties").ValueKind == JsonValueKind.Undefined &&
           Field(propSchema, "required").ValueKind == JsonValueKind.Undefined &&
           Field(propSchema, "additionalProperties").ValueKind == JsonValueKind.Undefined &&
           Field(propSchema, "items").ValueKind == JsonValueKind.Undefined {
            let typeProp = Field(propSchema, "type")
            if typeProp.ValueKind == JsonValueKind.String {
                let t = typeProp.GetString()!!
                let pred = TypePredicate(t, valueVar, representation)
                if pred != "" {
                    source.Line("${indent}if !($pred) { return \"Expected $t at '\" + $pathExpr + \"'.\" }")
                    if Text(propSchema, "format") == "date-time" {
                        source.Line("${indent}if !ContractValidation.IsDateTime($valueVar) { return \"Expected RFC 3339 date-time at '\" + $pathExpr + \"'.\" }")
                    }
                    return
                }
            }
        }
        let usePublicItems = publicItems && Field(propSchema, "x-public-items").ValueKind != JsonValueKind.Undefined
        let sub = QueueNode(propSchema, representation, publicItems: usePublicItems)
        if !usePublicItems && version != nil && version.ArrayName == wire {
            let legacy = QueueNode(version.LegacyArray)
            source.Line("${indent}let error = if ${HasEventVersion(version)} { $sub($valueVar, $pathExpr) }")
            source.Line("${indent}    else { $legacy($valueVar, $pathExpr) }")
            source.Line("${indent}if error != nil { return error }")
        } else {
            source.Line("${indent}if let err = $sub($valueVar, $pathExpr) { return err }")
        }
    }

    private func EmitArrayChecks(items JsonElement) {
        if items.ValueKind != JsonValueKind.Object || IsRawJson(items) {
            return
        }
        let sub = QueueNode(items)
        source.Line("        if value.ValueKind == JsonValueKind.Array {")
        source.Line("            var index = 0")
        source.Line("            for item in value.EnumerateArray() {")
        source.Line("                if let err = $sub(item, path + \"[\" + index.ToString(CultureInfo.InvariantCulture) + \"]\") { return err }")
        source.Line("                index++")
        source.Line("            }")
        source.Line("        }")
    }
}
