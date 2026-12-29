package Galaxy.Runtime.Core.PromptPreparation

import Galaxy.Base.Protocol
import Galaxy.Base.Redaction
import Galaxy.Base.Tools
import Galaxy.Contracts
import Galaxy.Runtime.Core.Events
import Galaxy.Runtime.Core.Prompts
import Galaxy.Runtime.Core.Providers
import System
import System.Buffers
import System.Collections.Generic
import System.Collections.Immutable
import System.Globalization
import System.Linq
import System.Numerics
import System.Security.Cryptography
import System.Text.Json

internal data class PreparedPromptContext(Fingerprint string, SystemMessage string, Tools JsonElement?,
                                          Variables JsonElement, Blocks SegmentedSystemContent? = nil,
                                          Surface SessionToolSurface? = nil,
                                          BuiltinToolNames IReadOnlySet[string]? = nil, AgentMode string? = nil,
                                          ExternalToolUpdate ExternalToolUpdate? = nil) {
    internal prop ModelContent MessageContent -> if let blocks = Blocks { blocks } else { TextContent(SystemMessage) }
}

internal data class PromptCapture(Document JsonElement, Model ModelIdentity? = nil,
                                  BuildTools Func[SessionToolSurface]? = nil, UserModel UserMessageModel? = nil,
                                  Replay ModelReplayEnvironment? = nil, ToolSnapshot RunToolSnapshot? = nil,
                                  SessionMode string? = nil, ExternalToolUpdate ExternalToolUpdate? = nil)

internal data class ExternalToolUpdate(Revision int64, Model string?) {
    internal func Covers(model string, previousRevision int64) bool ->
        (Model == nil || Model == model) && Revision > previousRevision
}

internal data class RunToolSnapshot(Inputs SessionToolInputs, Facts BuiltinToolFacts, Policy SessionToolPolicy,
                                   ExternalRevision int64)

internal sealed class PromptPublication(cache PreparedPromptCache, capture PromptCapture, interactionId string?) {
    internal prop Prepared PreparedPromptContext? { get; private set; }

    internal func Draft() SystemMessageEventBuilder ->
        SystemMessageEventBuilder("", "system").WithInteractionId(interactionId)
            .WithMetadata(SystemMessageMetadataBuilder().WithVariables(capture.Document.GetProperty("variables")))

    internal func Render(data JsonElement, redaction MatcherSnapshot?) JsonElement {
        let prompt = cache.Prepare(capture, redaction)
        Prepared = prompt
        let fields = Dictionary[string, JsonElement](StringComparer.Ordinal)
        for field in data.EnumerateObject() { fields[field.Name] = field.Value }
        fields["content"] = EventEmissionFields.StringValue(prompt.SystemMessage)
        if let blocks = prompt.Blocks {
            let buffer = ArrayBufferWriter[uint8]()
            using let writer = Utf8JsonWriter(buffer)
            writer.WriteStartArray()
            for block in blocks.Blocks { block.Raw.WriteTo(writer) }
            writer.WriteEndArray()
            writer.Flush()
            fields["contentBlocks"] = JsonElement.Parse(buffer.WrittenSpan)
        }
        // Only this typed publisher may exempt the fixed, runtime-authored role from redaction.
        fields["role"] = EventEmissionFields.StringValue("system")
        return EventEmissionFields.Payload(fields)
    }
}

internal sealed class PreparedPromptCache {
    private let gate object = Object()
    private var prepared PreparedPromptContext? = nil

    internal func Prepare(capture PromptCapture, redaction MatcherSnapshot? = nil) PreparedPromptContext {
        let inputs = capture.Document
        let fingerprint = Fingerprint(inputs, redaction)
        lock gate {
            if let previous = prepared {
                if previous.Fingerprint == fingerprint {
                    return if previous.ExternalToolUpdate == capture.ExternalToolUpdate { previous }
                        else { previous with { ExternalToolUpdate = capture.ExternalToolUpdate } }
                }
            }
            let surface = capture.BuildTools?.Invoke()
            let assembler = SafeAssembler(inputs.GetProperty("assembler"), redaction, surface?.PromptBlocks())
            let prompt = SystemPromptAssembler.Assemble(SystemPromptInput.Parse(assembler))
            let safe = redaction?.RedactText(prompt.SystemMessage, true) ?? prompt.SystemMessage
            // Only the assembled limitations section can set the boundary, not appended host text.
            var blocks = if prompt.Segments.Any(segment -> segment.Segment == "environment_limitations") {
                SystemPromptLayout.TwoBlocks(safe)
            } else { nil }
            var content = safe
            if blocks != nil {
                let flattened = blocks.Flatten()
                content = redaction?.RedactText(flattened, true) ?? flattened
                if content != flattened { blocks = nil }
            }
            let tools JsonElement? = if surface != nil {
                JsonElement.Parse(surface.Definitions(), JsonDocumentOptions{MaxDepth: MaxDocumentDepth})
            } else { nil }
            let builtinNames = if surface != nil {
                surface.Tools.Where(tool -> tool.Source == SessionToolSource.Builtin).Select(tool -> tool.Name)
                    .ToImmutableHashSet(StringComparer.Ordinal)
            } else { nil }
            let next = PreparedPromptContext(fingerprint, content, tools,
                inputs.GetProperty("variables").Clone(), blocks, surface, builtinNames, ProjectionField.Text(inputs, "mode"),
                capture.ExternalToolUpdate)
            prepared = next
            return next
        }
    }

    shared {
        // The input values keep the wire limit; wrapping them in a fingerprint document adds levels.
        internal const MaxDocumentDepth int32 = Limits.MaxJsonNestingDepth + 4

        internal func Fingerprint(value JsonElement, redaction MatcherSnapshot? = nil) string {
            let buffer = ArrayBufferWriter[uint8]()
            using let writer = Utf8JsonWriter(buffer, JsonWriterOptions{MaxDepth: MaxDocumentDepth})
            if redaction != nil {
                writer.WriteStartObject()
                writer.WriteNumber("clientCount", redaction.Client.Count)
                writer.WritePropertyName("inputs")
                WriteCanonical(writer, value)
                writer.WriteNumber("rotationVersion", redaction.RotationVersion)
                writer.WriteEndObject()
            } else {
                WriteCanonical(writer, value)
            }
            writer.Flush()
            return "sha256:" + Convert.ToHexStringLower(SHA256.HashData(buffer.WrittenSpan))
        }

        private func SafeAssembler(value JsonElement, redaction MatcherSnapshot?, toolBlocks string?) JsonElement {
            if redaction == nil && toolBlocks == nil { return value }
            let buffer = ArrayBufferWriter[uint8]()
            using let writer = Utf8JsonWriter(buffer, JsonWriterOptions{MaxDepth: MaxDocumentDepth})
            writer.WriteStartObject()
            for field in value.EnumerateObject() {
                if toolBlocks != nil && field.Name == "toolInstructionBlocks" { continue }
                writer.WritePropertyName(field.Name)
                // Match decoded dynamic input before normalization or XML escaping can split a secret.
                if redaction != nil && field.Value.ValueKind == JsonValueKind.String {
                    writer.WriteStringValue(redaction.RedactText(field.Value.GetString()!!, true))
                } else { field.Value.WriteTo(writer) }
            }
            if toolBlocks != nil {
                writer.WriteString("toolInstructionBlocks", redaction?.RedactText(toolBlocks, true) ?? toolBlocks)
            }
            writer.WriteEndObject()
            writer.Flush()
            return JsonElement.Parse(buffer.WrittenSpan, JsonDocumentOptions{MaxDepth: MaxDocumentDepth})
        }

        private func WriteCanonical(writer Utf8JsonWriter, value JsonElement) {
            switch value.ValueKind {
                case JsonValueKind.Object {
                    writer.WriteStartObject()
                    // Duplicate names use the same last-value semantics as JsonElement.GetProperty.
                    let fields = Dictionary[string, JsonElement](StringComparer.Ordinal)
                    for field in value.EnumerateObject() { fields[field.Name] = field.Value }
                    for field in fields.OrderBy(field -> field.Key, StringComparer.Ordinal) {
                        writer.WritePropertyName(field.Key)
                        WriteCanonical(writer, field.Value)
                    }
                    writer.WriteEndObject()
                }
                case JsonValueKind.Array {
                    writer.WriteStartArray()
                    for item in value.EnumerateArray() { WriteCanonical(writer, item) }
                    writer.WriteEndArray()
                }
                case JsonValueKind.Number { writer.WriteRawValue(CanonicalNumber(value.GetRawText()), skipInputValidation: true) }
                case JsonValueKind.String { writer.WriteStringValue(value.GetString()) }
                default { value.WriteTo(writer) }
            }
        }

        // Normalize decimal spelling without rounding or expanding large exponents.
        private func CanonicalNumber(text string) string {
            let negative = text[0] == '-'
            let parts = text.Split([]char{'e', 'E'}, 2)
            let coefficient = if negative { parts[0].Substring(1) } else { parts[0] }
            let point = coefficient.IndexOf('.')
            let digits = coefficient.Replace(".", "").TrimStart('0')
            if digits.Length == 0 { return "0" }
            let significant = digits.TrimEnd('0')
            let fraction = if point < 0 { 0 } else { coefficient.Length - point - 1 }
            let exponent = (if parts.Length == 2 { BigInteger.Parse(parts[1], CultureInfo.InvariantCulture) } else { BigInteger.Zero }) +
                digits.Length - significant.Length - fraction
            return (if negative { "-" } else { "" }) + significant +
                (if exponent.IsZero { "" } else { "e" + exponent.ToString(CultureInfo.InvariantCulture) })
        }
    }
}
