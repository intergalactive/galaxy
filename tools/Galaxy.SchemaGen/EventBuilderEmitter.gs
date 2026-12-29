package Galaxy.Tools.SchemaGen

import System
import System.Collections.Generic
import System.Globalization
import System.IO
import System.Text.Json

// Generates nested DTO required-assignment validators, nested DTO builders, and
// per-event writer builders that enforce every required field at every depth.
internal class EventBuilderEmitter {
    private let source Source = Source()
    private let session WireEmitter
    private let peer WireEmitter?

    internal init(session WireEmitter, peer WireEmitter? = nil) {
        this.session = session
        this.peer = peer
        source.Line("import System")
        source.Line("import System.Collections.Generic")
        source.Line("import System.Globalization")
        source.Line("import System.Text.Json\n")
    }

    internal func Emit() string {
        ValidateTraversal()
        let knownObjects = AssignmentObjects()
        let eventPayloads = HashSet[string](StringComparer.Ordinal)
        for ev in session.EmittedEvents {
            let _ = eventPayloads.Add(ev.PayloadName)
        }
        let nestedBuilders = HashSet[string](StringComparer.Ordinal)
        for name, _ in knownObjects {
            if !eventPayloads.Contains(name) {
                session.Reserve("${name}Builder")
                let _ = nestedBuilders.Add(name)
            }
        }

        // 1. Emit recursive required-field assignment checks on every emitted SessionEvents DTO.
        for name, info in knownObjects {
            EmitValidateRequiredAssigned(name, info)
        }

        // 2. Emit fluent required-field builders for every nested object DTO.
        for name, info in knownObjects {
            if nestedBuilders.Contains(name) {
                EmitNestedDtoBuilder(name, info, nestedBuilders)
            }
        }

        // 3. Emit per-event writer builders.
        for ev in session.EmittedEvents {
            if knownObjects.TryGetValue(ev.PayloadName, out let objInfo) {
                session.Reserve("${ev.VariantName}Builder")
                EmitObjectBuilder(ev, objInfo, nestedBuilders)
            } else if let scalarKind = ScalarKind(ev.PayloadName) {
                session.Reserve("${ev.VariantName}Builder")
                EmitScalarBuilder(ev, scalarKind)
            } else if ev.PayloadName == "JsonElement" {
                session.Reserve("${ev.VariantName}Builder")
                EmitScalarBuilder(ev, "JsonElement")
            } else {
                throw InvalidDataException("Event '${ev.Tag}' payload '${ev.PayloadName}' has no writer-builder projection.")
            }
        }
        return source.Finish().TrimEnd('\n') + "\n"
    }

    private func AssignmentObjects() SortedDictionary[string, EmittedObjectInfo] {
        let objects = SortedDictionary[string, EmittedObjectInfo](StringComparer.Ordinal)
        for name, info in session.AssignmentObjects {
            objects.Add(name, info)
        }
        if let foreign = peer {
            for name, info in foreign.AssignmentObjects {
                objects.Add(name, info)
            }
        }
        return objects
    }

    internal func ValidateTraversal() {
        let scalars = SortedSet[string](session.EmittedScalars.Keys, StringComparer.Ordinal)
        for _, info in AssignmentObjects() {
            for prop in info.Properties { let _ = HasNestedDto(prop.BaseKind) }
        }
        for name in scalars { let _ = HasNestedDto(name) }
    }

    private func EmitValidateRequiredAssigned(name string, info EmittedObjectInfo) {
        source.Line("public partial class $name {")
        source.Line("    internal func ValidateRequiredAssigned(path string, visited HashSet[Object]) string? {")
        source.Line("        if !visited.Add(this) { return \"Cyclic payload at '\" + path + \"'.\" }")
        source.Line("        defer visited.Remove(this)")
        for prop in info.Properties {
            if prop.Required {
                source.Line("        if !_has${prop.Member} {")
                source.Line("            return \"Missing required field '\" + path + \".\" + ${Quote(prop.Wire)} + \"'.\"")
                source.Line("        }")
                if !prop.IsValueType && !prop.AllowsNull {
                    source.Line("        if ${prop.Member} == nil {")
                    source.Line("            return \"Missing required field '\" + path + \".\" + ${Quote(prop.Wire)} + \"'.\"")
                    source.Line("        }")
                }
            }

            EmitNestedAssignmentCheck(prop.BaseKind, prop.Member, "path + \".\" + ${Quote(prop.Wire)}",
                "        ", 0, true)
        }
        source.Line("        return nil")
        source.Line("    }")
        source.Line("}\n")
    }

    private func CollectionElement(kind string, prefix string) string? ->
        if kind.StartsWith(prefix, StringComparison.Ordinal) && kind.EndsWith("]", StringComparison.Ordinal) {
            kind.Substring(prefix.Length, kind.Length - prefix.Length - 1)
        } else { nil }

    private func NullableElement(kind string) string? ->
        if kind.EndsWith("?", StringComparison.Ordinal) { kind.Substring(0, kind.Length - 1) } else { nil }

    private func ScalarKind(kind string) string? ->
        session.EmittedScalars.GetValueOrDefault(kind) ?? peer?.EmittedScalars.GetValueOrDefault(kind)

    private func OptionalKind(kind string) string? ->
        session.OptionalReferenceKinds.GetValueOrDefault(kind) ?? peer?.OptionalReferenceKinds.GetValueOrDefault(kind)

    private func HasNestedDto(kind string) bool {
        let visited = HashSet[string](StringComparer.Ordinal)
        var current = kind
        while visited.Add(current) {
            if Primitive(current) || current is "JsonElement" or "OptionalMoney" { return false }
            if session.AssignmentObjects.ContainsKey(current) || peer?.AssignmentObjects.ContainsKey(current) == true ||
               session.AssignmentUnions.Contains(current) { return true }
            let inner = NullableElement(current) ?? OptionalKind(current) ??
                        ScalarKind(current) ?? CollectionElement(current, "List[") ??
                        CollectionElement(current, "Dictionary[string, ")
            if inner == nil {
                throw InvalidDataException("Required-assignment checks cannot traverse emitted type '$current'.")
            }
            current = inner
        }
        // A cycle of collection wrappers with no object DTO has no assignment flags.
        return false
    }

    private func EmitNestedAssignmentCheck(
        kind string, expr string, path string, indent string, depth int32, nullable bool
    ) {
        if !HasNestedDto(kind) { return }
        let suffix = depth.ToString(CultureInfo.InvariantCulture)
        let value = if nullable { "nested$suffix" } else { expr }
        let body = if nullable { indent + "    " } else { indent }
        if let underlying = NullableElement(kind) {
            EmitNestedAssignmentCheck(underlying, expr, path, indent, depth, true)
            return
        }
        if let wrapped = OptionalKind(kind) {
            EmitNestedAssignmentCheck(wrapped, "$expr.Value", path, indent, depth, true)
            return
        }
        if nullable {
            source.Line("${indent}if let $value = $expr {")
        } else {
            source.Line("${indent}if $expr == nil { return \"Missing required object at '\" + $path + \"'.\" }")
        }
        if let scalar = ScalarKind(kind) {
            EmitNestedAssignmentCheck(scalar, "$value.Value", path, body, depth + 1, false)
        } else if let item = CollectionElement(kind, "List[") {
            let index = "index$suffix"
            source.Line("${body}var $index = 0")
            source.Line("${body}for item$suffix in $value {")
            EmitNestedAssignmentCheck(item, "item$suffix", "$path + \"[\" + $index.ToString(CultureInfo.InvariantCulture) + \"]\"",
                body + "    ", depth + 1, false)
            source.Line("${body}    $index++")
            source.Line("${body}}")
        } else if let item = CollectionElement(kind, "Dictionary[string, ") {
            source.Line("${body}for key$suffix, item$suffix in $value {")
            EmitNestedAssignmentCheck(item, "item$suffix", "$path + \".\" + key$suffix",
                body + "    ", depth + 1, false)
            source.Line("${body}}")
        } else {
            source.Line("${body}if let err = $value.ValidateRequiredAssigned($path, visited) { return err }")
        }
        if nullable { source.Line("${indent}}") }
    }

    private func EmitNestedDtoBuilder(
        dtoName string,
        objInfo EmittedObjectInfo,
        nestedBuilders HashSet[string]
    ) {
        let builderName = "${dtoName}Builder"
        let symbols = GeneratedTypeNames(builderName)
        symbols.ReserveMembers([]string{"data", "Build"})
        let requiredProps = List[EmittedPropertyInfo]()
        for prop in objInfo.Properties {
            if prop.Required {
                let _ = symbols.Member("has${prop.Member}")
                requiredProps.Add(prop)
            }
        }

        source.Line("public partial class $builderName {")
        for req in requiredProps {
            source.Line("    private var has${req.Member} bool = false")
        }
        source.Line("    private let data $dtoName = $dtoName()\n")
        source.Line("    public init() { }\n")

        EmitRequiredConstructor(requiredProps, symbols, "")
        EmitPropertySetters(builderName, objInfo, nestedBuilders, symbols)

        source.Line("    public func Build() $dtoName {")
        for req in requiredProps {
            source.Line("        if !has${req.Member} {")
            source.Line("            throw InvalidOperationException(\"Missing required field '\" + ${Quote(req.Wire)} + \"' on '\" + ${Quote(dtoName)} + \"'.\")")
            source.Line("        }")
        }
        source.Line("        if let missing = data.ValidateRequiredAssigned(${Quote(dtoName)}, HashSet[Object](ContractReferenceComparer[Object].Instance)) {")
        source.Line("            throw InvalidOperationException(missing)")
        source.Line("        }")
        source.Line("        let raw = JsonSerializer.SerializeToElement(data, SessionEventsJsonContext.Default.$dtoName)")
        source.Line("        return ContractWire.Read(raw, SessionEventsJsonContext.Default.$dtoName)")
        source.Line("    }")
        source.Line("}\n")
    }

    private func EmitObjectBuilder(
        ev EmittedEventInfo,
        objInfo EmittedObjectInfo,
        nestedBuilders HashSet[string]
    ) {
        let builderName = "${ev.VariantName}Builder"
        let symbols = EventBuilderNames(builderName)
        let _ = symbols.Member("data")
        let alwaysEph = if ev.AlwaysEphemeral { "true" } else { "false" }
        let requiredProps = List[EmittedPropertyInfo]()
        for prop in objInfo.Properties {
            if prop.Required {
                let _ = symbols.Member("has${prop.Member}")
                requiredProps.Add(prop)
            }
        }

        source.Line("public partial class $builderName : SessionEventBuilder {")
        for req in requiredProps {
            source.Line("    private var has${req.Member} bool = false")
        }
        source.Line("    private let data ${ev.PayloadName} = ${ev.PayloadName}()\n")

        source.Line("    public init() : base(${Quote(ev.Tag)}, $alwaysEph) { }\n")

        EmitRequiredConstructor(requiredProps, symbols, " : base(${Quote(ev.Tag)}, $alwaysEph)")
        EmitPropertySetters(builderName, objInfo, nestedBuilders, symbols)

        source.Line("    public func BuildData() ${ev.PayloadName} {")
        for req in requiredProps {
            source.Line("        if !has${req.Member} {")
            source.Line("            throw InvalidOperationException(\"Missing required field '\" + ${Quote(req.Wire)} + \"' on event '\" + ${Quote(ev.Tag)} + \"'.\")")
            source.Line("        }")
        }
        source.Line("        if let missing = data.ValidateRequiredAssigned(\"data\", HashSet[Object](ContractReferenceComparer[Object].Instance)) {")
        source.Line("            throw InvalidOperationException(\"Invalid payload for event '\" + ${Quote(ev.Tag)} + \"': \" + missing)")
        source.Line("        }")
        source.Line("        let raw = JsonSerializer.SerializeToElement(data, SessionEventsJsonContext.Default.${ev.PayloadName})")
        let validate = if ev.Tag == "tool.execution_complete" { "ValidateWriterPayload" } else { "ValidatePayload" }
        source.Line("        let validation = SessionEventRecordValidator.$validate(${Quote(ev.Tag)}, raw)")
        source.Line("        if validation.Status == SessionEventPayloadStatus.Invalid {")
        source.Line("            throw InvalidOperationException(\"Invalid payload for event '\" + ${Quote(ev.Tag)} + \"': \" + (validation.Reason ?? \"schema validation failed\"))")
        source.Line("        }")
        if ev.Tag == "external_tool.requested" {
            source.Line("        if let name = ContractValidation.MissingExternalToolRequestField(raw) {")
            source.Line("            throw InvalidOperationException(\"Missing required field '\" + name + \"' on event 'external_tool.requested'.\")")
            source.Line("        }")
        }
        source.Line("        return ContractWire.Read(raw, SessionEventsJsonContext.Default.${ev.PayloadName})")
        source.Line("    }\n")

        source.Line("    public override func BuildRawData() JsonElement {")
        source.Line("        let built = BuildData()")
        source.Line("        return JsonSerializer.SerializeToElement(built, SessionEventsJsonContext.Default.${ev.PayloadName})")
        source.Line("    }\n")

        EmitBuildEnvelope(ev)
        source.Line("}\n")
    }

    private func EmitPropertySetters(
        builderName string,
        objInfo EmittedObjectInfo,
        nestedBuilders HashSet[string],
        symbols GeneratedTypeNames
    ) {
        for prop in objInfo.Properties {
            let paramType = BuilderParamType(prop)
            let setter = symbols.Member("With${prop.Member}")
            symbols.ReserveParameters("$setter($paramType)", []string{"value"})
            source.Line("    public func $setter(value $paramType) $builderName {")
            if prop.Required && !prop.IsValueType && !prop.AllowsNull {
                source.Line("        if value == nil { throw ArgumentNullException(\"value\") }")
            }
            if prop.BaseKind == "JsonElement" {
                source.Line("        data.${prop.Member} = value.Clone()")
            } else {
                source.Line("        data.${prop.Member} = value")
            }
            if prop.Required {
                source.Line("        has${prop.Member} = true")
            }
            source.Line("        return this")
            source.Line("    }\n")

            if nestedBuilders.Contains(prop.BaseKind) {
                symbols.ReserveParameters("$setter(${prop.BaseKind}Builder)", []string{"builder"})
                if prop.Required {
                    source.Line("    public func With${prop.Member}(builder ${prop.BaseKind}Builder) $builderName {")
                    source.Line("        if builder == nil { throw ArgumentNullException(\"builder\") }")
                    source.Line("        return With${prop.Member}(builder.Build())")
                    source.Line("    }\n")
                } else {
                    source.Line("    public func With${prop.Member}(builder ${prop.BaseKind}Builder?) $builderName {")
                    source.Line("        return With${prop.Member}(if builder == nil { nil } else { builder.Build() })")
                    source.Line("    }\n")
                }
            } else if let enumType = prop.ExtensibleEnumType {
                symbols.ReserveParameters("$setter(string)", []string{"value"})
                if prop.Required {
                    source.Line("    public func With${prop.Member}(value string) $builderName {")
                    source.Line("        if value == nil { throw ArgumentNullException(\"value\") }")
                    source.Line("        return With${prop.Member}($enumType(value))")
                    source.Line("    }\n")
                } else {
                    source.Line("    public func With${prop.Member}(value string?) $builderName {")
                    let converted = "if value == nil { nil } else { $enumType(value) }"
                    let wrapped = if prop.AllowsNull { "${prop.BaseKind}($converted)" } else { converted }
                    source.Line("        return With${prop.Member}($wrapped)")
                    source.Line("    }\n")
                }
            }
        }
    }

    private func EmitScalarBuilder(ev EmittedEventInfo, scalarKind string) {
        let builderName = "${ev.VariantName}Builder"
        let alwaysEph = if ev.AlwaysEphemeral { "true" } else { "false" }
        let defaultExpr = if scalarKind == "JsonElement" { "JsonElement.Parse(\"{}\")" } else { "default($scalarKind)" }
        let checksNested = HasNestedDto(scalarKind)
        let symbols = EventBuilderNames(builderName)
        symbols.ReserveMembers([]string{"payload", "WithValue"})
        symbols.ReserveParameters("WithValue", []string{"value"})
        if checksNested { let _ = symbols.Member("ValidatePayloadAssigned") }

        source.Line("public partial class $builderName : SessionEventBuilder {")
        source.Line("    private var payload $scalarKind = $defaultExpr\n")
        source.Line("    public init() : base(${Quote(ev.Tag)}, $alwaysEph) { }\n")
        source.Line("    public func WithValue(value $scalarKind) $builderName {")
        if scalarKind == "JsonElement" {
            source.Line("        payload = value.Clone()")
        } else {
            source.Line("        payload = value")
        }
        source.Line("        return this")
        source.Line("    }\n")

        source.Line("    public func BuildData() ${ev.PayloadName} {")
        if checksNested {
            source.Line("        if let missing = ValidatePayloadAssigned() {")
            source.Line("            throw InvalidOperationException(\"Invalid payload for event '\" + ${Quote(ev.Tag)} + \"': \" + missing)")
            source.Line("        }")
        }
        let built = if ev.PayloadName == "JsonElement" { "payload.Clone()" } else { "${ev.PayloadName}(payload)" }
        source.Line("        let built = $built")
        source.Line("        let raw = ${RawDataExpression(ev)}")
        source.Line("        let validation = SessionEventRecordValidator.ValidatePayload(${Quote(ev.Tag)}, raw)")
        source.Line("        if validation.Status == SessionEventPayloadStatus.Invalid {")
        source.Line("            throw InvalidOperationException(\"Invalid payload for event '\" + ${Quote(ev.Tag)} + \"': \" + (validation.Reason ?? \"schema validation failed\"))")
        source.Line("        }")
        source.Line("        return built")
        source.Line("    }\n")
        if checksNested {
            source.Line("    private func ValidatePayloadAssigned() string? {")
            source.Line("        let visited = HashSet[Object](ContractReferenceComparer[Object].Instance)")
            EmitNestedAssignmentCheck(scalarKind, "payload", "\"data\"", "        ", 0, false)
            source.Line("        return nil\n    }\n")
        }

        source.Line("    public override func BuildRawData() JsonElement {")
        source.Line("        let built = BuildData()")
        source.Line("        return ${RawDataExpression(ev)}")
        source.Line("    }\n")

        EmitBuildEnvelope(ev)
        source.Line("}\n")
    }

    private func EmitBuildEnvelope(ev EmittedEventInfo) {
        source.Line("    public func Build(envelope SessionEventEnvelope) ${ev.VariantName} {")
        source.Line("        if envelope == nil { throw ArgumentNullException(\"envelope\") }")
        source.Line("        if envelope.Type != ${Quote(ev.Tag)} {")
        source.Line("            throw ArgumentException(\"Expected envelope type '\" + ${Quote(ev.Tag)} + \"', got '\" + envelope.Type + \"'.\", \"envelope\")")
        source.Line("        }")
        if ev.AlwaysEphemeral {
            source.Line("        if envelope.Ephemeral != true {")
            source.Line("            throw InvalidOperationException(\"Event '\" + ${Quote(ev.Tag)} + \"' is always ephemeral and requires ephemeral: true.\")")
            source.Line("        }")
        }
        source.Line("        let built = BuildData()")
        source.Line("        let raw = ${RawDataExpression(ev)}")
        source.Line("        let wireEnvelope = envelope.CopyWithPayload(${Quote(ev.Tag)}, raw, \"envelope\")")
        source.Line("        return ${ev.VariantName}(wireEnvelope, built, raw)")
        source.Line("    }\n")
        source.Line("    public override func BuildEvent(envelope SessionEventEnvelope) SessionEvent -> Build(envelope)")
    }

    private func RawDataExpression(ev EmittedEventInfo) string ->
        if ev.PayloadName == "JsonElement" { "built" } else { "JsonSerializer.SerializeToElement(built, SessionEventsJsonContext.Default.${ev.PayloadName})" }

    private func EventBuilderNames(builderName string) GeneratedTypeNames {
        let symbols = GeneratedTypeNames(builderName)
        symbols.ReserveMembers([]string{"EventType", "IsAlwaysEphemeral", "Build", "BuildData", "BuildRawData", "BuildEvent"})
        symbols.ReserveParameters("Build", []string{"envelope"})
        symbols.ReserveParameters("BuildEvent", []string{"envelope"})
        return symbols
    }

    private func EmitRequiredConstructor(requiredProps List[EmittedPropertyInfo], symbols GeneratedTypeNames, baseCall string) {
        if requiredProps.Count == 0 { return }
        let ctorParams = List[string]()
        let ctorCalls = List[string]()
        for req in requiredProps {
            let logicalName = char.ToLowerInvariant(req.Member[0]).ToString() + req.Member.Substring(1)
            let paramName = "$$" + symbols.Parameter("init", logicalName)
            ctorParams.Add("$paramName ${BuilderParamType(req)}")
            ctorCalls.Add("        let _ = With${req.Member}($paramName)")
        }
        source.Line("    public init(${string.Join(", ", ctorParams)})$baseCall {")
        for call in ctorCalls { source.Line(call) }
        source.Line("    }\n")
    }

    private func BuilderParamType(prop EmittedPropertyInfo) string {
        if prop.Required && !prop.AllowsNull {
            return prop.BaseKind
        }
        return prop.TypeName
    }
}
