package Galaxy.Sdk

import System
import System.Collections.Generic
import System.Text
import System.Text.Json

public sealed class ToolBinaryResult {
    public prop Data string
    public prop MimeType string
    public prop Type string
    public prop Description string?

    public init() {
        Data = ""
        MimeType = ""
        Type = "resource"
    }
}

public sealed class ToolResultObject {
    public prop TextResultForLlm string
    public prop BinaryResultsForLlm IReadOnlyList[ToolBinaryResult]?
    public prop ResultType string
    public prop Error string?
    public prop SessionLog string?
    public prop ToolReferences IReadOnlyList[string]?

    public init() {
        TextResultForLlm = ""
        ResultType = "success"
    }

    shared {
        internal func IsResultType(value string?) bool ->
            value == "success" || value == "failure" || value == "rejected" || value == "denied" || value == "timeout"

        // Maps an MCP CallToolResult ({content: [...], isError?}) onto the tool result shape.
        public func FromMcpCallToolResult(result JsonElement) ToolResultObject {
            if result.ValueKind != JsonValueKind.Object {
                throw ArgumentException("An MCP CallToolResult must be a JSON object.", nameof(result))
            }
            let text = List[string]()
            let binaries = List[ToolBinaryResult]()
            if result.TryGetProperty("content", out let content) && content.ValueKind == JsonValueKind.Array {
                for block in content.EnumerateArray() {
                    if block.ValueKind != JsonValueKind.Object { continue }
                    let kind = Text(block, "type")
                    if kind == "text" {
                        if let value = Text(block, "text") { text.Add(value) }
                    } else if kind == "image" {
                        if let data = Text(block, "data") {
                            binaries.Add(ToolBinaryResult{Data: data, MimeType: Text(block, "mimeType") ?? "", Type: "image"})
                        }
                    } else if kind == "resource" && block.TryGetProperty("resource", out let resource) &&
                              resource.ValueKind == JsonValueKind.Object {
                        if let value = Text(resource, "text") { text.Add(value) }
                        if let blob = Text(resource, "blob") {
                            binaries.Add(ToolBinaryResult{
                                Data: blob, MimeType: Text(resource, "mimeType") ?? "application/octet-stream", Type: "resource",
                                Description: Text(resource, "uri")
                            })
                        }
                    }
                }
            }
            let failed = result.TryGetProperty("isError", out let error) && error.ValueKind == JsonValueKind.True
            return ToolResultObject{
                TextResultForLlm: string.Join("\n", text),
                BinaryResultsForLlm: if binaries.Count == 0 { nil } else { binaries },
                ResultType: failed ? "failure" : "success"
            }
        }

        private func Text(value JsonElement, name string) string? {
            if value.TryGetProperty(name, out let property) && property.ValueKind == JsonValueKind.String { return property.GetString() }
            return nil
        }

        internal func Write(writer Utf8JsonWriter, result ToolResultObject) {
            if !IsResultType(result.ResultType) {
                throw ArgumentException("The tool resultType must be success, failure, rejected, denied or timeout.")
            }
            writer.WriteStartObject()
            writer.WriteString("textResultForLlm", result.TextResultForLlm ?? "")
            if let binaries = result.BinaryResultsForLlm {
                writer.WriteStartArray("binaryResultsForLlm")
                for binary in binaries {
                    if binary == nil { continue }
                    writer.WriteStartObject()
                    writer.WriteString("data", binary.Data ?? "")
                    writer.WriteString("mimeType", binary.MimeType ?? "")
                    writer.WriteString("type", binary.Type ?? "resource")
                    if let description = binary.Description { writer.WriteString("description", description) }
                    writer.WriteEndObject()
                }
                writer.WriteEndArray()
            }
            writer.WriteString("resultType", result.ResultType)
            if let error = result.Error { writer.WriteString("error", error) }
            if let log = result.SessionLog { writer.WriteString("sessionLog", log) }
            if let references = result.ToolReferences {
                writer.WriteStartArray("toolReferences")
                for reference in references { writer.WriteStringValue(reference) }
                writer.WriteEndArray()
            }
            writer.WriteEndObject()
        }
    }
}
