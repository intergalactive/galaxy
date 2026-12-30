package OpaqueJsonFixture

import System
import System.IO
import System.Text.Json
import System.Text.Json.Nodes
import System.Threading.Tasks

// The guardrail test scans these call sites without executing them.
public shared class DepthCases {
    private let configured JsonDocumentOptions = JsonDocumentOptions{MaxDepth: 1000}

    public func DocumentDefault(text string) JsonDocument -> JsonDocument.Parse(text)
    public func ElementDefault(bytes ReadOnlySpan[uint8]) JsonElement -> JsonElement.Parse(bytes)
    public func NodeDefault(text string) JsonNode? -> JsonNode.Parse(text)

    public func ReaderDefault(bytes []uint8) bool {
        var reader = Utf8JsonReader(bytes)
        return reader.Read()
    }

    public func StateWithoutDepth() JsonReaderState -> JsonReaderState(JsonReaderOptions{AllowTrailingCommas: true})
    public func OptionsWithoutDepth(text string) JsonElement -> JsonElement.Parse(text, JsonDocumentOptions{AllowTrailingCommas: true})

    public async func DocumentDefaultAsync(stream Stream) Task[JsonDocument] {
        await Task.Yield()
        return await JsonDocument.ParseAsync(stream)
    }

    public func Explicit(text string) JsonElement -> JsonElement.Parse(text, JsonDocumentOptions{MaxDepth: 1000})

    public func ExplicitReader(bytes []uint8) bool {
        var reader = Utf8JsonReader(bytes, JsonReaderOptions{AllowTrailingCommas: true, MaxDepth: 1000})
        return reader.Read()
    }

    public async func ExplicitAsync(stream Stream) Task[JsonDocument] {
        await Task.Yield()
        return await JsonDocument.ParseAsync(stream, JsonDocumentOptions{MaxDepth: 1000})
    }

    public func Configured(text string) JsonElement -> JsonElement.Parse(text, configured)
    public func Literal() JsonElement -> JsonElement.Parse("{\"type\":\"object\"}")
    public func Suppressed(text string) JsonElement -> JsonElement.Parse(text)
}

public shared class OpaqueCopy {
    public func Name(property JsonProperty) string -> property.Name
    public func Text(value JsonElement) string? -> value.GetString()
    public func Copy(value JsonElement, writer Utf8JsonWriter) { value.WriteTo(writer) }
    public func CopyProperty(property JsonProperty, writer Utf8JsonWriter) { property.WriteTo(writer) }
    public func Deferred() Func[JsonElement, string?] -> value -> value.GetString()

    public func Raw(value JsonElement, writer Utf8JsonWriter) {
        writer.WriteRawValue(value.GetRawText(), skipInputValidation: true)
    }
}

public shared class ModeledFields {
    public func Name(property JsonProperty) string -> property.Name
    public func Text(value JsonElement) string? -> value.GetString()
    public func Copy(value JsonElement, writer Utf8JsonWriter) { value.WriteTo(writer) }
}
