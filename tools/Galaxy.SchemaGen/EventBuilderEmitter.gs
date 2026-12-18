package Galaxy.Tools.SchemaGen

import System
import System.Collections.Generic
import System.Globalization
import System.Text.Json

// Generates nested DTO required-assignment validators, nested DTO builders, and
// per-event writer builders that enforce every required field at every depth.
internal class EventBuilderEmitter {
    private let source Source = Source()

    internal init() {
        source.Line("import System")
        source.Line("import System.Collections.Generic")
        source.Line("import System.Globalization")
        source.Line("import System.Text.Json\n")
    }

    internal func Emit(session WireEmitter) string {
        let knownObjects = SortedDictionary[string, EmittedObjectInfo](StringComparer.Ordinal)
        for name, info in session.EmittedObjects {
            if name != "SessionEventEnvelope" {
                knownObjects[name] = info
            }
        }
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
            EmitValidateRequiredAssigned(name, info, knownObjects, session.OptionalReferenceKinds)
        }

        // 2. Emit fluent required-field builders for every nested object DTO.
        for name, info in knownObjects {
            if nestedBuilders.Contains(name) {
                EmitNestedDtoBuilder(name, info, nestedBuilders)
            }
        }

        // 3. Emit per-event writer builders.
        let envelopeShape = session.EnvelopeShape
        for ev in session.EmittedEvents {
            if session.EmittedObjects.TryGetValue(ev.PayloadName, out let objInfo) {
                session.Reserve("${ev.VariantName}Builder")
                EmitObjectBuilder(ev, objInfo, envelopeShape, nestedBuilders)
            } else if session.EmittedScalars.TryGetValue(ev.PayloadName, out let scalarKind) {
                session.Reserve("${ev.VariantName}Builder")
                EmitScalarBuilder(ev, scalarKind, envelopeShape, knownObjects, session.OptionalReferenceKinds)
            }
        }
        return source.Finish().TrimEnd('\n') + "\n"
    }

    private func EmitValidateRequiredAssigned(
        name string,
        info EmittedObjectInfo,
        knownObjects SortedDictionary[string, EmittedObjectInfo],
        optionalReferences Dictionary[string, string]
    ) {
        source.Line("public partial class $name {")
        source.Line("    internal func ValidateRequiredAssigned(path string) string? {")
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
                "        ", 0, true, knownObjects, optionalReferences)
        }
        source.Line("        return nil")
        source.Line("    }")
        source.Line("}\n")
    }

    private func CollectionElement(kind string, prefix string) string? ->
        if kind.StartsWith(prefix, StringComparison.Ordinal) && kind.EndsWith("]", StringComparison.Ordinal) {
            kind.Substring(prefix.Length, kind.Length - prefix.Length - 1)
        } else { nil }

    private func HasNestedDto(kind string, knownObjects SortedDictionary[string, EmittedObjectInfo],
                              optionalReferences Dictionary[string, string]) bool {
        let inner = optionalReferences.GetValueOrDefault(kind) ?? CollectionElement(kind, "List[") ??
                    CollectionElement(kind, "Dictionary[string, ")
        return if inner == nil { knownObjects.ContainsKey(kind) } else { HasNestedDto(inner, knownObjects, optionalReferences) }
    }

    private func EmitNestedAssignmentCheck(
        kind string, expr string, path string, indent string, depth int32, nullable bool,
        knownObjects SortedDictionary[string, EmittedObjectInfo], optionalReferences Dictionary[string, string]
    ) {
        if !HasNestedDto(kind, knownObjects, optionalReferences) { return }
        let suffix = depth.ToString(CultureInfo.InvariantCulture)
        let value = if nullable { "nested$suffix" } else { expr }
        let body = if nullable { indent + "    " } else { indent }
        if optionalReferences.TryGetValue(kind, out let wrapped) {
            EmitNestedAssignmentCheck(wrapped, "$expr.Value", path, indent, depth, true, knownObjects, optionalReferences)
            return
        }
        if nullable {
            source.Line("${indent}if let $value = $expr {")
        } else {
            source.Line("${indent}if $expr == nil { return \"Missing required object at '\" + $path + \"'.\" }")
        }
        if let item = CollectionElement(kind, "List[") {
            let index = "index$suffix"
            source.Line("${body}var $index = 0")
            source.Line("${body}for item$suffix in $value {")
            EmitNestedAssignmentCheck(item, "item$suffix", "$path + \"[\" + $index.ToString(CultureInfo.InvariantCulture) + \"]\"",
                body + "    ", depth + 1, false, knownObjects, optionalReferences)
            source.Line("${body}    $index++")
            source.Line("${body}}")
        } else if let item = CollectionElement(kind, "Dictionary[string, ") {
            source.Line("${body}for key$suffix, item$suffix in $value {")
            EmitNestedAssignmentCheck(item, "item$suffix", "$path + \".\" + key$suffix",
                body + "    ", depth + 1, false, knownObjects, optionalReferences)
            source.Line("${body}}")
        } else {
            source.Line("${body}if let err = $value.ValidateRequiredAssigned($path) { return err }")
        }
        if nullable { source.Line("${indent}}") }
    }

    private func EmitNestedDtoBuilder(
        dtoName string,
        objInfo EmittedObjectInfo,
        nestedBuilders HashSet[string]
    ) {
        let builderName = "${dtoName}Builder"
        let requiredProps = List[EmittedPropertyInfo]()
        for prop in objInfo.Properties {
            if prop.Required {
                requiredProps.Add(prop)
            }
        }

        source.Line("public partial class $builderName {")
        for req in requiredProps {
            source.Line("    private var has${req.Member} bool = false")
        }
        source.Line("    private let data $dtoName = $dtoName()\n")
        source.Line("    public init() { }\n")

        if requiredProps.Count > 0 {
            let ctorParams = List[string]()
            let ctorCalls = List[string]()
            for req in requiredProps {
                let paramName = SafeParam(req.Wire)
                let paramType = BuilderParamType(req)
                ctorParams.Add("$paramName $paramType")
                ctorCalls.Add("        let _ = With${req.Member}($paramName)")
            }
            source.Line("    public init(${string.Join(", ", ctorParams)}) {")
            for call in ctorCalls {
                source.Line(call)
            }
            source.Line("    }\n")
        }

        EmitPropertySetters(builderName, objInfo, nestedBuilders)

        source.Line("    public func Build() $dtoName {")
        for req in requiredProps {
            source.Line("        if !has${req.Member} {")
            source.Line("            throw InvalidOperationException(\"Missing required field '\" + ${Quote(req.Wire)} + \"' on '\" + ${Quote(dtoName)} + \"'.\")")
            source.Line("        }")
        }
        source.Line("        if let missing = data.ValidateRequiredAssigned(${Quote(dtoName)}) {")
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
        envelopeShape ObjectShape?,
        nestedBuilders HashSet[string]
    ) {
        let builderName = "${ev.VariantName}Builder"
        let alwaysEph = if ev.AlwaysEphemeral { "true" } else { "false" }
        let requiredProps = List[EmittedPropertyInfo]()
        for prop in objInfo.Properties {
            if prop.Required {
                requiredProps.Add(prop)
            }
        }

        source.Line("public partial class $builderName : SessionEventBuilder {")
        for req in requiredProps {
            source.Line("    private var has${req.Member} bool = false")
        }
        source.Line("    private let data ${ev.PayloadName} = ${ev.PayloadName}()\n")

        source.Line("    public init() : base(${Quote(ev.Tag)}, $alwaysEph) { }\n")

        if requiredProps.Count > 0 {
            let ctorParams = List[string]()
            let ctorCalls = List[string]()
            for req in requiredProps {
                let paramName = SafeParam(req.Wire)
                let paramType = BuilderParamType(req)
                ctorParams.Add("$paramName $paramType")
                ctorCalls.Add("        let _ = With${req.Member}($paramName)")
            }
            source.Line("    public init(${string.Join(", ", ctorParams)}) : base(${Quote(ev.Tag)}, $alwaysEph) {")
            for call in ctorCalls {
                source.Line(call)
            }
            source.Line("    }\n")
        }

        EmitPropertySetters(builderName, objInfo, nestedBuilders)

        source.Line("    public func BuildData() ${ev.PayloadName} {")
        for req in requiredProps {
            source.Line("        if !has${req.Member} {")
            source.Line("            throw InvalidOperationException(\"Missing required field '\" + ${Quote(req.Wire)} + \"' on event '\" + ${Quote(ev.Tag)} + \"'.\")")
            source.Line("        }")
        }
        source.Line("        if let missing = data.ValidateRequiredAssigned(\"data\") {")
        source.Line("            throw InvalidOperationException(\"Invalid payload for event '\" + ${Quote(ev.Tag)} + \"': \" + missing)")
        source.Line("        }")
        source.Line("        let raw = JsonSerializer.SerializeToElement(data, SessionEventsJsonContext.Default.${ev.PayloadName})")
        source.Line("        let validation = SessionEventRecordValidator.ValidatePayload(${Quote(ev.Tag)}, raw)")
        source.Line("        if validation.Status == SessionEventPayloadStatus.Invalid {")
        source.Line("            throw InvalidOperationException(\"Invalid payload for event '\" + ${Quote(ev.Tag)} + \"': \" + (validation.Reason ?? \"schema validation failed\"))")
        source.Line("        }")
        source.Line("        return ContractWire.Read(raw, SessionEventsJsonContext.Default.${ev.PayloadName})")
        source.Line("    }\n")

        source.Line("    public override func BuildRawData() JsonElement {")
        source.Line("        let built = BuildData()")
        source.Line("        return JsonSerializer.SerializeToElement(built, SessionEventsJsonContext.Default.${ev.PayloadName})")
        source.Line("    }\n")

        EmitBuildEnvelope(ev, envelopeShape)
        source.Line("}\n")
    }

    private func EmitPropertySetters(
        builderName string,
        objInfo EmittedObjectInfo,
        nestedBuilders HashSet[string]
    ) {
        for prop in objInfo.Properties {
            let paramType = BuilderParamType(prop)
            source.Line("    public func With${prop.Member}(value $paramType) $builderName {")
            if prop.Required && !prop.IsValueType && !prop.AllowsNull {
                source.Line("        ArgumentNullException.ThrowIfNull(value)")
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
                if prop.Required {
                    source.Line("    public func With${prop.Member}(builder ${prop.BaseKind}Builder) $builderName {")
                    source.Line("        ArgumentNullException.ThrowIfNull(builder)")
                    source.Line("        return With${prop.Member}(builder.Build())")
                    source.Line("    }\n")
                } else {
                    source.Line("    public func With${prop.Member}(builder ${prop.BaseKind}Builder?) $builderName {")
                    source.Line("        return With${prop.Member}(if builder == nil { nil } else { builder.Build() })")
                    source.Line("    }\n")
                }
            } else if let enumType = prop.ExtensibleEnumType {
                if prop.Required {
                    source.Line("    public func With${prop.Member}(value string) $builderName {")
                    source.Line("        ArgumentNullException.ThrowIfNull(value)")
                    source.Line("        return With${prop.Member}($enumType(value))")
                    source.Line("    }\n")
                } else {
                    source.Line("    public func With${prop.Member}(value string?) $builderName {")
                    let converted = "if value == nil { nil } else { $enumType(value) }"
                    let wrapped = if prop.AllowsNull { "${prop.BaseKind}($converted)" } else { converted }
                    source.Line("        return With${prop.Member}($wrapped)")
                    source.Line("    }\n")
                }
            } else if prop.IsNullableStringElement {
                source.Line("    public func With${prop.Member}(value string?) $builderName {")
                source.Line("        data.${prop.Member} = ContractWire.StringElement(value)")
                source.Line("        return this")
                source.Line("    }\n")
            }
        }
    }

    private func EmitScalarBuilder(
        ev EmittedEventInfo, scalarKind string, envelopeShape ObjectShape?,
        knownObjects SortedDictionary[string, EmittedObjectInfo], optionalReferences Dictionary[string, string]
    ) {
        let builderName = "${ev.VariantName}Builder"
        let alwaysEph = if ev.AlwaysEphemeral { "true" } else { "false" }
        let defaultExpr = if scalarKind == "JsonElement" { "JsonElement.Parse(\"{}\")" } else { "default($scalarKind)" }
        let checksNested = HasNestedDto(scalarKind, knownObjects, optionalReferences)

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
        source.Line("        let built = ${ev.PayloadName}(payload)")
        source.Line("        let raw = JsonSerializer.SerializeToElement(built, SessionEventsJsonContext.Default.${ev.PayloadName})")
        source.Line("        let validation = SessionEventRecordValidator.ValidatePayload(${Quote(ev.Tag)}, raw)")
        source.Line("        if validation.Status == SessionEventPayloadStatus.Invalid {")
        source.Line("            throw InvalidOperationException(\"Invalid payload for event '\" + ${Quote(ev.Tag)} + \"': \" + (validation.Reason ?? \"schema validation failed\"))")
        source.Line("        }")
        source.Line("        return built")
        source.Line("    }\n")
        if checksNested {
            source.Line("    private func ValidatePayloadAssigned() string? {")
            EmitNestedAssignmentCheck(scalarKind, "payload", "\"data\"", "        ", 0, false, knownObjects, optionalReferences)
            source.Line("        return nil\n    }\n")
        }

        source.Line("    public override func BuildRawData() JsonElement {")
        source.Line("        let built = BuildData()")
        source.Line("        return JsonSerializer.SerializeToElement(built, SessionEventsJsonContext.Default.${ev.PayloadName})")
        source.Line("    }\n")

        EmitBuildEnvelope(ev, envelopeShape)
        source.Line("}\n")
    }

    private func EmitBuildEnvelope(ev EmittedEventInfo, envelopeShape ObjectShape?) {
        source.Line("    public func Build(envelope SessionEventEnvelope) ${ev.VariantName} {")
        source.Line("        ArgumentNullException.ThrowIfNull(envelope)")
        source.Line("        if envelope.Type != ${Quote(ev.Tag)} {")
        source.Line("            throw ArgumentException(\"Expected envelope type '\" + ${Quote(ev.Tag)} + \"', got '\" + envelope.Type + \"'.\", \"envelope\")")
        source.Line("        }")
        if ev.AlwaysEphemeral {
            source.Line("        if envelope.Ephemeral != true {")
            source.Line("            throw InvalidOperationException(\"Event '\" + ${Quote(ev.Tag)} + \"' is always ephemeral and requires ephemeral: true.\")")
            source.Line("        }")
        }
        source.Line("        let built = BuildData()")
        source.Line("        let raw = JsonSerializer.SerializeToElement(built, SessionEventsJsonContext.Default.${ev.PayloadName})")
        if let shape = envelopeShape {
            let copy = List[string]()
            for wire in shape.Fields.Keys {
                let member = Identifier(wire)
                let expression = switch wire {
                    case "type": Quote(ev.Tag)
                    case "data": "raw"
                    default: "envelope.$member"
                }
                copy.Add("$member: $expression")
            }
            if shape.HasExtensionData {
                copy.Add("AdditionalProperties: envelope.AdditionalProperties")
            }
            source.Line("        let wireEnvelope = SessionEventEnvelope{${string.Join(", ", copy)}}")
        } else {
            source.Line("        let wireEnvelope = envelope")
        }
        source.Line("        return ${ev.VariantName}(wireEnvelope, built, raw)")
        source.Line("    }\n")
        source.Line("    public override func BuildEvent(envelope SessionEventEnvelope) SessionEvent -> Build(envelope)")
    }

    private func BuilderParamType(prop EmittedPropertyInfo) string {
        if prop.Required && !prop.AllowsNull {
            return prop.BaseKind
        }
        return prop.TypeName
    }

    private func SafeParam(wire string) string {
        let id = Identifier(wire)
        let camel = char.ToLowerInvariant(id[0]).ToString() + id.Substring(1)
        return switch camel {
            case "async" or "await" or "base" or "bool" or "break" or "case" or "cast" or "catch" or "char" or
                 "class" or "const" or "continue" or "data" or "decimal" or "default" or "defer" or "else" or
                 "enum" or "event" or "false" or "finally" or "for" or "func" or "guard" or "if" or "import" or
                 "in" or "init" or "interface" or "internal" or "is" or "let" or "nil" or "object" or "open" or
                 "out" or "override" or "package" or "params" or "private" or "prop" or "public" or "ref" or
                 "rethrow" or "return" or "sealed" or "shared" or "string" or "struct" or "switch" or "this" or
                 "throw" or "true" or "try" or "type" or "typeof" or "using" or "var" or "while" or "with":
                camel + "Value"
            default: camel
        }
    }
}
