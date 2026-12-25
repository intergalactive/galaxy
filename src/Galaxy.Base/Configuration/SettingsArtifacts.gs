package Galaxy.Base.Configuration

import Galaxy.Base.Strings
import System
import System.Buffers
import System.Globalization
import System.Linq
import System.Numerics
import System.Text.Json

public shared class SettingsArtifacts {
    public const SchemaFile string = "settings.schema.json"
    public const MetadataFile string = "settings.metadata.json"
    public const SchemaId string = "https://galaxy.intergalactive.dev/docs/schemas/settings/1.schema.json"
    private const RetryRangeOrderRef string = "#/$$defs/retryRangeOrder"

    public func GenerateSchema() []uint8 -> GenerateSchema(SettingsRegistry.Product)

    public func PrepareSchemaInput(value JsonElement, repository bool = false) JsonElement ->
        if repository { SettingsInput.PrepareRepository(value) }
        else { SettingsInput.PrepareUserSchema(value, SettingsRegistry.Product.Root) }

    internal func GenerateSchema(metadata SettingsMetadata) []uint8 -> Render(writer -> {
        writer.WriteStartObject()
        writer.WriteString("$$schema", "https://json-schema.org/draft/2020-12/schema")
        writer.WriteString("$$id", SchemaId)
        writer.WriteString("$$comment", SettingsStrings.SchemaInputComment())
        writer.WriteString("type", "object")
        WriteProperties(writer, metadata.Root)
        if metadata.Leaves.Any(leaf -> leaf.Kind == SettingKind.RetryStatusArray) {
            WriteRetryRangeDefinitions(writer)
        }
        writer.WriteEndObject()
    })

    public func GenerateMetadata() []uint8 -> Render(writer -> {
        writer.WriteStartArray()
        for leaf in SettingsRegistry.Product.Leaves {
            writer.WriteStartObject()
            writer.WriteString("path", leaf.Path)
            writer.WriteString("kind", KindName(leaf.Kind))
            writer.WriteString("description", leaf.Description)
            writer.WriteString("audience", if leaf.Audience == SettingAudience.Public { "public" } else { "experimental" })
            WriteOptions(writer, "options", leaf.Options)
            writer.WriteBoolean("managedOnly", leaf.ManagedOnly)
            WriteDefault(writer, leaf.DefaultValue)
            if leaf.Required { writer.WriteBoolean("required", true) }
            if leaf.AbsolutePath { writer.WriteBoolean("absolutePath", true) }
            if leaf.ClampMin != nil { writer.WriteNumber("clampMin", leaf.ClampMin.Value) }
            if leaf.ClampMax != nil { writer.WriteNumber("clampMax", leaf.ClampMax.Value) }
            if leaf.ZeroOrAtLeast != nil { writer.WriteNumber("zeroOrAtLeast", leaf.ZeroOrAtLeast.Value) }
            writer.WriteEndObject()
        }
        writer.WriteEndArray()
    })

    private func WriteProperties(writer Utf8JsonWriter, node SettingsNode) {
        writer.WriteStartObject("properties")
        if node.Path.Length == 0 {
            writer.WriteStartObject("$$schema")
            writer.WriteString("description", SettingsStrings.Description("$$schema"))
            WriteDefault(writer, nil)
            writer.WriteString("type", "string")
            writer.WriteEndObject()
        }
        for child in node.Children.Values {
            if child.Description == nil { continue }
            writer.WriteStartObject(child.Name)
            writer.WriteString("description", child.Description)
            let leaf = child.Leaf
            WriteDefault(writer, leaf?.DefaultValue)
            if leaf != nil { WriteLeaf(writer, leaf) }
            else {
                if child.BooleanAlias {
                    writer.WriteStartArray("type")
                    writer.WriteStringValue("object")
                    writer.WriteStringValue("boolean")
                    writer.WriteEndArray()
                } else { writer.WriteString("type", "object") }
                WriteProperties(writer, child)
            }
            writer.WriteEndObject()
        }
        writer.WriteEndObject()

        writer.WriteStartObject("patternProperties")
        for child in node.Children.Values {
            if child.Description == nil { continue }
            writer.WriteStartObject(child.AliasPattern())
            // A local JSON Pointer targets the same rule for all alternate spellings.
            writer.WriteString("$$ref", "#/properties/" + child.Path.Replace(".", "/properties/"))
            writer.WriteEndObject()
        }
        writer.WriteEndObject()
        writer.WriteBoolean("additionalProperties", !node.ClosedObject)
        let required = node.Children.Values.Where(child -> child.Leaf?.Required == true).ToArray()
        if required.Length != 0 {
            writer.WriteStartArray("allOf")
            for child in required {
                writer.WriteStartObject()
                WriteRequired(writer, child)
                writer.WriteEndObject()
            }
            writer.WriteEndArray()
        }
    }

    private func WriteRequired(writer Utf8JsonWriter, child SettingsNode) {
        // JSON Schema's required keyword only accepts exact names. Also allow a matching alias.
        writer.WriteStartArray("anyOf")
        writer.WriteStartObject()
        writer.WriteStartArray("required")
        writer.WriteStringValue(child.Name)
        writer.WriteEndArray()
        writer.WriteEndObject()
        writer.WriteStartObject()
        writer.WriteStartObject("not")
        writer.WriteStartObject("propertyNames")
        writer.WriteStartObject("not")
        writer.WriteString("pattern", child.AliasPattern())
        writer.WriteEndObject()
        writer.WriteEndObject()
        writer.WriteEndObject()
        writer.WriteEndObject()
        writer.WriteEndArray()
    }

    private func WriteLeaf(writer Utf8JsonWriter, leaf SettingLeaf) {
        writer.WriteString("type", switch leaf.Kind {
            case SettingKind.StringArray, SettingKind.RetryStatusArray: "array"
            case SettingKind.BooleanMap: "object"
            default: KindName(leaf.Kind)
        })
        if leaf.Options.Length != 0 { WriteOptions(writer, "enum", leaf.Options) }
        if leaf.AbsolutePath { writer.WriteString("pattern", SettingLeaf.AbsolutePathPattern) }
        if leaf.Kind == SettingKind.StringArray {
            writer.WriteStartObject("items")
            writer.WriteString("type", "string")
            writer.WriteEndObject()
        } else if leaf.Kind == SettingKind.RetryStatusArray {
            writer.WriteStartObject("items")
            writer.WriteStartArray("oneOf")
            writer.WriteStartObject()
            WriteHttpStatus(writer)
            writer.WriteEndObject()
            writer.WriteStartObject()
            writer.WriteString("type", "array")
            writer.WriteNumber("minItems", 1)
            writer.WriteNumber("maxItems", 2)
            writer.WriteStartObject("items")
            WriteHttpStatus(writer)
            writer.WriteEndObject()
            writer.WriteStartObject("if")
            writer.WriteNumber("minItems", 2)
            writer.WriteEndObject()
            writer.WriteStartObject("then")
            writer.WriteString("$$ref", RetryRangeOrderRef)
            writer.WriteEndObject()
            writer.WriteEndObject()
            writer.WriteEndArray()
            writer.WriteEndObject()
        } else if leaf.Kind == SettingKind.BooleanMap {
            writer.WriteStartObject("additionalProperties")
            writer.WriteString("type", "boolean")
            writer.WriteEndObject()
        }
        // Clamps change effective values, not the set of valid inputs.
        if leaf.ClampMin != nil && leaf.ClampMax != nil {
            let min = leaf.ClampMin.Value.ToString(System.Globalization.CultureInfo.InvariantCulture)
            let max = leaf.ClampMax.Value.ToString(System.Globalization.CultureInfo.InvariantCulture)
            writer.WriteString("$$comment", "Effective values are clamped to $min–$max.")
        }
        if leaf.ZeroOrAtLeast != nil {
            writer.WriteStartArray("anyOf")
            writer.WriteStartObject()
            writer.WriteNumber("const", 0)
            writer.WriteEndObject()
            writer.WriteStartObject()
            writer.WriteNumber("minimum", leaf.ZeroOrAtLeast.Value)
            writer.WriteEndObject()
            writer.WriteEndArray()
        }
    }

    private func KindName(kind SettingKind) string -> switch kind {
        case SettingKind.String: "string"
        case SettingKind.Boolean: "boolean"
        case SettingKind.Integer: "integer"
        case SettingKind.StringArray: "stringArray"
        case SettingKind.RetryStatusArray: "retryStatusArray"
        case SettingKind.BooleanMap: "booleanMap"
        default: throw InvalidOperationException()
    }

    private func WriteHttpStatus(writer Utf8JsonWriter) {
        writer.WriteString("type", "integer")
        writer.WriteNumber("minimum", RetryStatusRange.Minimum)
        writer.WriteNumber("maximum", RetryStatusRange.Maximum)
    }

    private func WriteRetryRangeDefinitions(writer Utf8JsonWriter) {
        let highestBit = BitOperations.Log2(uint32(RetryStatusRange.Maximum))
        writer.WriteStartObject("$$defs")
        writer.WriteStartObject("retryRangeOrder")
        WriteRetryRangeOrder(writer, highestBit)
        writer.WriteEndObject()
        for bit in Enumerable.Range(0, highestBit + 1) {
            let mask = 1 << bit
            writer.WriteStartObject(RetryStatusBitName(bit))
            if bit == 0 {
                writer.WriteStartObject("not")
                writer.WriteNumber("multipleOf", 2)
                writer.WriteEndObject()
            } else {
                let statuses = Enumerable.Range(RetryStatusRange.Minimum, RetryStatusRange.Maximum - RetryStatusRange.Minimum + 1)
                    .Where(status -> (status & mask) != 0).ToArray()
                let first = statuses[0]
                let last = statuses[statuses.Length - 1]
                if last - first + 1 == statuses.Length {
                    writer.WriteNumber("minimum", first)
                    writer.WriteNumber("maximum", last)
                } else {
                    writer.WritePropertyName("enum")
                    let numbers = String.Join(",", statuses.Select(status -> status.ToString(CultureInfo.InvariantCulture)))
                    writer.WriteRawValue("[$numbers]")
                }
            }
            writer.WriteEndObject()
        }
        writer.WriteEndObject()
    }

    private func WriteRetryRangeOrder(writer Utf8JsonWriter, bit int32) {
        // The highest differing bit decides the order. Equal bits defer to the next bit.
        writer.WriteStartObject("not")
        WriteRetryStatusBitPair(writer, bit, firstSet: true)
        writer.WriteEndObject()
        if bit == 0 { return }
        writer.WriteStartObject("if")
        WriteRetryStatusBitPair(writer, bit, firstSet: false)
        writer.WriteEndObject()
        writer.WriteStartObject("else")
        WriteRetryRangeOrder(writer, bit - 1)
        writer.WriteEndObject()
    }

    private func WriteRetryStatusBitPair(writer Utf8JsonWriter, bit int32, firstSet bool) {
        let bitRef = "#/$$defs/" + RetryStatusBitName(bit)
        writer.WriteStartArray("prefixItems")
        for set in []bool{firstSet, !firstSet} {
            writer.WriteStartObject()
            if !set { writer.WriteStartObject("not") }
            writer.WriteString("$$ref", bitRef)
            if !set { writer.WriteEndObject() }
            writer.WriteEndObject()
        }
        writer.WriteEndArray()
    }

    private func RetryStatusBitName(bit int32) string -> "retryStatusBit" + bit.ToString(CultureInfo.InvariantCulture)

    private func WriteOptions(writer Utf8JsonWriter, name string, options []string) {
        writer.WriteStartArray(name)
        for value in options { writer.WriteStringValue(value) }
        writer.WriteEndArray()
    }

    private func WriteDefault(writer Utf8JsonWriter, value JsonElement?) {
        writer.WritePropertyName("default")
        if value == nil { writer.WriteNullValue() }
        else { value.Value.WriteTo(writer) }
    }

    private func Render(write Action[Utf8JsonWriter]) []uint8 {
        let output = ArrayBufferWriter[uint8]()
        using let writer = Utf8JsonWriter(output, JsonWriterOptions{Indented: true, NewLine: "\n"})
        write(writer)
        writer.Flush()
        output.GetSpan(1)[0] = 10
        output.Advance(1)
        return output.WrittenSpan.ToArray()
    }
}
