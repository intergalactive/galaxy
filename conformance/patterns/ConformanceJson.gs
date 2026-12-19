package Galaxy.Conformance.Patterns

import Galaxy.Base.Protocol
import System
import System.Text
import System.Text.Json

public shared class ConformanceJson {
    private let utf8 UTF8Encoding = UTF8Encoding(false, true)

    public func Parse(text string, maxDepth int32) JsonElement {
        return ParseBytes(utf8.GetBytes(text), maxDepth)
    }

    public func ParseBytes(raw []uint8, maxDepth int32) JsonElement {
        let _ = utf8.GetCharCount(raw)
        return ParseTyped(JsonSurrogateRepair.Repair(raw), maxDepth)
    }

    public func ParseWire(raw []uint8, maxDepth int32) (JsonElement, string?) {
        let _ = utf8.GetCharCount(raw)
        let repaired = JsonSurrogateRepair.Repair(raw)
        let value = ParseTyped(repaired, maxDepth)
        if Object.ReferenceEquals(raw, repaired) || value.ValueKind != JsonValueKind.Object {
            return (value, nil)
        }
        var reader = Utf8JsonReader(ReadOnlySpan[uint8](repaired), JsonReaderOptions{MaxDepth: maxDepth})
        while reader.Read() {
            if reader.CurrentDepth == 1 && reader.TokenType == JsonTokenType.PropertyName && reader.ValueTextEquals("id") {
                let _ = reader.Read()
                if reader.TokenType == JsonTokenType.String {
                    let start = int32(reader.TokenStartIndex)
                    return (value, utf8.GetString(raw, start, int32(reader.BytesConsumed) - start))
                }
                break
            }
        }
        return (value, nil)
    }

    private func ParseTyped(bytes []uint8, maxDepth int32) JsonElement {
        return JsonElement.Parse(ReadOnlySpan[uint8](bytes), JsonDocumentOptions{MaxDepth: maxDepth, AllowDuplicateProperties: false})
    }
}
