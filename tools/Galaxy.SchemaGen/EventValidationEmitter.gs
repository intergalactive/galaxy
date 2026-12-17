package Galaxy.Tools.SchemaGen

import System
import System.Collections.Generic
import System.Globalization
import System.Text.Json

// Generates NativeAOT-safe, reflection-free per-type payload checks matching 03 §10.2.
internal class EventValidationEmitter {
    private let root JsonElement
    private let source Source = Source()
    private let emittedDefs HashSet[string] = HashSet[string](StringComparer.Ordinal)
    private let pendingDefs Queue[Tuple[string, JsonElement]] = Queue[Tuple[string, JsonElement]]()
    private let pendingNodes Queue[Tuple[string, JsonElement]] = Queue[Tuple[string, JsonElement]]()
    private var nextNodeId int32 = 0

    internal init(root JsonElement) {
        this.root = root
        source.Line("import System")
        source.Line("import System.Globalization")
        source.Line("import System.Text.Json\n")
    }

    internal func Emit(allCases SortedDictionary[string, JsonElement]) string {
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

        source.Line("    public func ValidatePayload(tag string, data JsonElement) SessionEventValidationResult {")
        source.Line("        try {")
        source.Line("            return ValidatePayloadCore(tag, data)")
        source.Line("        } catch (InvalidOperationException) {")
        source.Line("            let raw = data.GetRawText()")
        source.Line("            if raw.Contains(\"\\\\u\", StringComparison.Ordinal) {")
        source.Line("                let sanitized = ContractWire.SanitizeLoneSurrogates(raw)")
        source.Line("                if sanitized != raw {")
        source.Line("                    try {")
        source.Line("                        using let doc = JsonDocument.Parse(sanitized)")
        source.Line("                        return ValidatePayloadCore(tag, doc.RootElement)")
        source.Line("                    } catch (InvalidOperationException) { }")
        source.Line("                }")
        source.Line("            }")
        source.Line("            return SessionEventValidationResult(SessionEventPayloadStatus.Invalid, \"Invalid string encoding in event payload.\")")
        source.Line("        }")
        source.Line("    }\n")

        source.Line("    private func ValidatePayloadCore(tag string, data JsonElement) SessionEventValidationResult {")
        if allCases.Count > 0 {
            source.Line("        return switch tag {")
            for tag, _ in allCases {
                let fn = "ValidateEvent_${Identifier(tag)}"
                source.Line("            case ${Quote(tag)}: Wrap($fn(data, \"data\"))")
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

        for tag, payload in allCases {
            EmitValidator("ValidateEvent_${Identifier(tag)}", payload)
        }

        while pendingDefs.Count > 0 || pendingNodes.Count > 0 {
            while pendingDefs.Count > 0 {
                let next = pendingDefs.Dequeue()
                EmitValidator("ValidateDef_${next.Item1}", next.Item2)
            }
            while pendingNodes.Count > 0 {
                let next = pendingNodes.Dequeue()
                EmitValidator(next.Item1, next.Item2)
            }
        }

        source.Line("}")
        return source.Finish()
    }

    private func QueueNode(schema JsonElement) string {
        let pointer = Text(schema, "$$ref")
        if pointer != "" && schema.GetPropertyCount() == 1 {
            if let defName = LocalDefinitionName(pointer) {
                EnsureDef(defName, Target(root, pointer))
                return "ValidateDef_$defName"
            }
        }
        let id = nextNodeId
        nextNodeId++
        let name = "ValidateNode_${id.ToString(CultureInfo.InvariantCulture)}"
        pendingNodes.Enqueue(Tuple.Create(name, schema))
        return name
    }

    private func EnsureDef(defName string, target JsonElement) {
        if emittedDefs.Add(defName) {
            pendingDefs.Enqueue(Tuple.Create(defName, target))
        }
    }

    private func LocalDefinitionName(pointer string) string? {
        let unescaped = Uri.UnescapeDataString(pointer)
        let parts = unescaped.Split('/')
        if parts.Length == 3 && parts[0] == "#" && (parts[1] == "definitions" || parts[1] == "$$defs") {
            return Identifier(parts[2].Replace("~1", "/").Replace("~0", "~"))
        }
        return nil
    }

    private func EmitValidator(funcName string, schema JsonElement) {
        source.Line("    private func $funcName(value JsonElement, path string) string? {")
        if schema.ValueKind == JsonValueKind.True {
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

        let pointer = Text(schema, "$$ref")
        if pointer != "" {
            let refFn = if let defName = LocalDefinitionName(pointer) {
                EnsureDef(defName, Target(root, pointer))
                "ValidateDef_$defName"
            } else {
                let id = nextNodeId
                nextNodeId++
                let sub = "ValidateNode_${id.ToString(CultureInfo.InvariantCulture)}"
                pendingNodes.Enqueue(Tuple.Create(sub, Target(root, pointer)))
                sub
            }
            source.Line("        if let err = $refFn(value, path) { return err }")
        }

        let allOf = Field(schema, "allOf")
        if allOf.ValueKind == JsonValueKind.Array {
            for part in allOf.EnumerateArray() {
                let sub = QueueNode(part)
                source.Line("        if let err = $sub(value, path) { return err }")
            }
        }

        let oneOfBranches = Field(schema, "oneOf")
        if oneOfBranches.ValueKind == JsonValueKind.Array && oneOfBranches.GetArrayLength() > 0 {
            source.Line("        var oneOfMatches = 0")
            for branch in oneOfBranches.EnumerateArray() {
                let sub = QueueNode(branch)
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
                let sub = QueueNode(branch)
                checks.Add("$sub(value, path) != nil")
            }
            source.Line("        if ${string.Join(" && ", checks)} {")
            source.Line("            return \"Value at '\" + path + \"' does not match any permitted schema alternative.\"")
            source.Line("        }")
        }

        EmitTypeCheck(schema)
        EmitConstCheck(schema)
        EmitClosedEnumCheck(schema)
        EmitMinLengthCheck(schema)
        EmitObjectChecks(schema)
        EmitArrayChecks(schema)

        source.Line("        return nil")
        source.Line("    }\n")
    }

    private func EmitTypeCheck(schema JsonElement) {
        let isUnsigned = Text(schema, "format") == "uint64" || Text(schema, "x-type") == "uint64"
        let typeProp = Field(schema, "type")
        if typeProp.ValueKind == JsonValueKind.String {
            let expected = typeProp.GetString()!!
            let check = TypePredicate(expected, "value", isUnsigned)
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
                    let pred = TypePredicate(t, "value", isUnsigned)
                    if pred != "" {
                        preds.Add("($pred)")
                        names.Add(t)
                    }
                }
            }
            if preds.Count > 0 {
                source.Line("        if !(${string.Join(" || ", preds)}) { return \"Expected ${string.Join(" or ", names)} at '\" + path + \"'.\" }")
            }
            return
        }

        // Infer object or array type when structural keywords exist without explicit type/ref/union.
        if Text(schema, "$$ref") == "" &&
           Field(schema, "oneOf").ValueKind == JsonValueKind.Undefined &&
           Field(schema, "anyOf").ValueKind == JsonValueKind.Undefined &&
           Field(schema, "allOf").ValueKind == JsonValueKind.Undefined {
            if Field(schema, "properties").ValueKind == JsonValueKind.Object ||
               Field(schema, "required").ValueKind == JsonValueKind.Array ||
               Field(schema, "additionalProperties").ValueKind == JsonValueKind.Object {
                source.Line("        if value.ValueKind != JsonValueKind.Object { return \"Expected object at '\" + path + \"'.\" }")
            } else if Field(schema, "items").ValueKind == JsonValueKind.Object {
                source.Line("        if value.ValueKind != JsonValueKind.Array { return \"Expected array at '\" + path + \"'.\" }")
            }
        }
    }

    private func TypePredicate(schemaType string, expr string, isUnsigned bool) string {
        return switch schemaType {
            case "object": "$expr.ValueKind == JsonValueKind.Object"
            case "array": "$expr.ValueKind == JsonValueKind.Array"
            case "string": "$expr.ValueKind == JsonValueKind.String"
            case "integer": if isUnsigned { "ContractValidation.IsUInt64($expr)" } else { "ContractValidation.IsInt64($expr)" }
            case "number": "$expr.ValueKind == JsonValueKind.Number"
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
            case JsonValueKind.String: "$expr.ValueKind == JsonValueKind.String && $expr.GetString() == ${Quote(literal.GetString()!!)}"
            case JsonValueKind.True: "$expr.ValueKind == JsonValueKind.True"
            case JsonValueKind.False: "$expr.ValueKind == JsonValueKind.False"
            case JsonValueKind.Null: "$expr.ValueKind == JsonValueKind.Null"
            case JsonValueKind.Number: "$expr.ValueKind == JsonValueKind.Number && $expr.GetDouble() == ${literal.GetDouble().ToString("R", CultureInfo.InvariantCulture)}"
            default: ""
        }
    }

    private func EmitMinLengthCheck(schema JsonElement) {
        let minLen = Field(schema, "minLength")
        if minLen.ValueKind == JsonValueKind.Number && minLen.TryGetInt32(out let n) && n > 0 {
            source.Line("        if value.ValueKind == JsonValueKind.String && value.GetString()!!.Length < ${n.ToString(CultureInfo.InvariantCulture)} {")
            source.Line("            return \"String shorter than ${n.ToString(CultureInfo.InvariantCulture)} at '\" + path + \"'.\"")
            source.Line("        }")
        }
    }

    private func EmitObjectChecks(schema JsonElement) {
        let requiredArr = Field(schema, "required")
        let propsObj = Field(schema, "properties")
        let addProps = Field(schema, "additionalProperties")

        let hasRequired = requiredArr.ValueKind == JsonValueKind.Array && requiredArr.GetArrayLength() > 0
        let hasProps = propsObj.ValueKind == JsonValueKind.Object && propsObj.GetPropertyCount() > 0
        let hasTypedAdd = addProps.ValueKind == JsonValueKind.Object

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
                propOrder.Add(prop.Name)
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
                EmitPropertyCheck(v, "path + \".\" + ${Quote(req)}", propSchema, "            ")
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
            source.Line("            if value.TryGetProperty(${Quote(opt)}, out let $v) && $v.ValueKind != JsonValueKind.Null {")
            EmitPropertyCheck(v, "path + \".\" + ${Quote(opt)}", propSchema, "                ")
            source.Line("            }")
        }

        if hasTypedAdd {
            let addSub = QueueNode(addProps)
            source.Line("            for entry in value.EnumerateObject() {")
            if propOrder.Count > 0 {
                let guards = List[string]()
                for known in propOrder {
                    guards.Add("entry.Name == ${Quote(known)}")
                }
                source.Line("                if ${string.Join(" || ", guards)} { continue }")
            }
            source.Line("                if let err = $addSub(entry.Value, path + \".\" + entry.Name) { return err }")
            source.Line("            }")
        }

        source.Line("        }")
    }

    private func EmitPropertyCheck(valueVar string, pathExpr string, propSchema JsonElement, indent string) {
        if propSchema.ValueKind == JsonValueKind.Object && propSchema.GetPropertyCount() == 0 {
            return
        }
        // Inline simple leaf primitive checks for concise, fast NativeAOT code.
        if propSchema.ValueKind == JsonValueKind.Object &&
           Text(propSchema, "$$ref") == "" &&
           Field(propSchema, "allOf").ValueKind == JsonValueKind.Undefined &&
           Field(propSchema, "oneOf").ValueKind == JsonValueKind.Undefined &&
           Field(propSchema, "anyOf").ValueKind == JsonValueKind.Undefined &&
           Field(propSchema, "enum").ValueKind == JsonValueKind.Undefined &&
           Field(propSchema, "const").ValueKind == JsonValueKind.Undefined &&
           Field(propSchema, "minLength").ValueKind == JsonValueKind.Undefined &&
           Field(propSchema, "properties").ValueKind == JsonValueKind.Undefined &&
           Field(propSchema, "required").ValueKind == JsonValueKind.Undefined &&
           Field(propSchema, "additionalProperties").ValueKind == JsonValueKind.Undefined &&
           Field(propSchema, "items").ValueKind == JsonValueKind.Undefined {
            let typeProp = Field(propSchema, "type")
            if typeProp.ValueKind == JsonValueKind.String {
                let t = typeProp.GetString()!!
                let isUnsigned = Text(propSchema, "format") == "uint64" || Text(propSchema, "x-type") == "uint64"
                let pred = TypePredicate(t, valueVar, isUnsigned)
                if pred != "" {
                    source.Line("${indent}if !($pred) { return \"Expected $t at '\" + $pathExpr + \"'.\" }")
                    return
                }
            }
        }
        let sub = QueueNode(propSchema)
        source.Line("${indent}if let err = $sub($valueVar, $pathExpr) { return err }")
    }

    private func EmitArrayChecks(schema JsonElement) {
        let items = Field(schema, "items")
        if items.ValueKind != JsonValueKind.Object {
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
