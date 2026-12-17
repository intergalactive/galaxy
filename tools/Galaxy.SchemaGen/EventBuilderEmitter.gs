package Galaxy.Tools.SchemaGen

import System
import System.Collections.Generic
import System.Text.Json

// Generates per-event writer builders that enforce every required payload field.
internal class EventBuilderEmitter {
    private let source Source = Source()

    internal init() {
        source.Line("import System")
        source.Line("import System.Collections.Generic")
        source.Line("import System.Text.Json\n")
    }

    internal func Emit(session WireEmitter) string {
        let envelopeShape = session.EnvelopeShape
        for ev in session.EmittedEvents {
            if session.EmittedObjects.TryGetValue(ev.PayloadName, out let objInfo) {
                EmitObjectBuilder(ev, objInfo, envelopeShape)
            } else if session.EmittedScalars.TryGetValue(ev.PayloadName, out let scalarKind) {
                EmitScalarBuilder(ev, scalarKind, envelopeShape)
            }
        }
        return source.Finish()
    }

    private func EmitObjectBuilder(ev EmittedEventInfo, objInfo EmittedObjectInfo, envelopeShape ObjectShape?) {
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

        for prop in objInfo.Properties {
            let paramType = BuilderParamType(prop)
            source.Line("    public func With${prop.Member}(value $paramType) $builderName {")
            if prop.Required && !prop.IsValueType {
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

            if prop.IsExtensibleEnum {
                if prop.Required {
                    source.Line("    public func With${prop.Member}(value string) $builderName {")
                    source.Line("        ArgumentNullException.ThrowIfNull(value)")
                    source.Line("        return With${prop.Member}(${prop.BaseKind}(value))")
                    source.Line("    }\n")
                } else {
                    source.Line("    public func With${prop.Member}(value string?) $builderName {")
                    source.Line("        return With${prop.Member}(if value == nil { nil } else { ${prop.BaseKind}(value) })")
                    source.Line("    }\n")
                }
            } else if prop.IsNullableStringElement {
                source.Line("    public func With${prop.Member}(value string?) $builderName {")
                source.Line("        data.${prop.Member} = ContractWire.StringElement(value)")
                source.Line("        return this")
                source.Line("    }\n")
            }
        }

        source.Line("    public func BuildData() ${ev.PayloadName} {")
        for req in requiredProps {
            source.Line("        if !has${req.Member} {")
            source.Line("            throw InvalidOperationException(\"Missing required field '\" + ${Quote(req.Wire)} + \"' on event '\" + ${Quote(ev.Tag)} + \"'.\")")
            source.Line("        }")
        }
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

    private func EmitScalarBuilder(ev EmittedEventInfo, scalarKind string, envelopeShape ObjectShape?) {
        let builderName = "${ev.VariantName}Builder"
        let alwaysEph = if ev.AlwaysEphemeral { "true" } else { "false" }
        let defaultExpr = if scalarKind == "JsonElement" { "JsonElement.Parse(\"{}\")" } else { "default($scalarKind)" }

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
        source.Line("        let built = ${ev.PayloadName}(payload)")
        source.Line("        let raw = JsonSerializer.SerializeToElement(built, SessionEventsJsonContext.Default.${ev.PayloadName})")
        source.Line("        let validation = SessionEventRecordValidator.ValidatePayload(${Quote(ev.Tag)}, raw)")
        source.Line("        if validation.Status == SessionEventPayloadStatus.Invalid {")
        source.Line("            throw InvalidOperationException(\"Invalid payload for event '\" + ${Quote(ev.Tag)} + \"': \" + (validation.Reason ?? \"schema validation failed\"))")
        source.Line("        }")
        source.Line("        return built")
        source.Line("    }\n")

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
        if prop.Required {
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
