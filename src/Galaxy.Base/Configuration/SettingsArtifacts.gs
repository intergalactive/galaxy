package Galaxy.Base.Configuration

import Galaxy.Base.Strings
import System
import System.Buffers
import System.Text.Json

public shared class SettingsArtifacts {
    public const SchemaFile string = "settings.schema.json"
    public const MetadataFile string = "settings.metadata.json"
    public const SchemaId string = "https://galaxy.intergalactive.dev/docs/schemas/settings/1.schema.json"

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
        writer.WriteBoolean("additionalProperties", true)
    }

    private func WriteLeaf(writer Utf8JsonWriter, leaf SettingLeaf) {
        writer.WriteString("type", switch leaf.Kind {
            case SettingKind.StringArray: "array"
            case SettingKind.BooleanMap: "object"
            default: KindName(leaf.Kind)
        })
        if leaf.Options.Length != 0 { WriteOptions(writer, "enum", leaf.Options) }
        if leaf.Kind == SettingKind.StringArray {
            writer.WriteStartObject("items")
            writer.WriteString("type", "string")
            writer.WriteEndObject()
        } else if leaf.Kind == SettingKind.BooleanMap {
            writer.WriteStartObject("additionalProperties")
            writer.WriteString("type", "boolean")
            writer.WriteEndObject()
        }
        // Clamps change effective values, not the set of valid inputs.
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
        case SettingKind.BooleanMap: "booleanMap"
        default: throw InvalidOperationException()
    }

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
