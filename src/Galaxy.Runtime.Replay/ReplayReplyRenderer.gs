package Galaxy.Runtime.Replay

import Galaxy.Base.Ids
import Galaxy.Base.Replay
import Galaxy.Base.Yaml
import System
import System.Collections.Generic
import System.Collections.ObjectModel
import System.Globalization
import System.Text.Json.Nodes
import System.Text.RegularExpressions

@assembly: System.Runtime.CompilerServices.InternalsVisibleTo("Galaxy.Base.Tests")

internal sealed class ReplayWireReply(status int32, contentType string, body []byte, retryAfter string? = nil) {
    internal let Status int32 = status
    internal let Body []byte = body
    internal let Headers IReadOnlyDictionary[string, []string] = CreateHeaders(contentType, retryAfter)

    shared {
        private func CreateHeaders(contentType string, retryAfter string?) IReadOnlyDictionary[string, []string] {
            let headers = Dictionary[string, []string](StringComparer.OrdinalIgnoreCase)
            headers.Add("content-type", []string{contentType})
            if retryAfter != nil { headers.Add("retry-after", []string{retryAfter}) }
            return ReadOnlyDictionary[string, []string](headers)
        }
    }
}

internal data class ReplayReplyContext(WireModel string, Stream bool, Mappings ReplayRenderMappings,
                                       Conversation ReplayReplyConversation?, IdStyle ToolCallIdStyle = ToolCallIdStyle.Standard)

internal interface IReplayReplyRenderer {
    func Render(reply RecordedMessage, context ReplayReplyContext) ReplayWireReply;
    func RenderError(error ErrorReply, mappings ReplayRenderMappings) ReplayWireReply;
}

internal sealed class ReplayReplyRenderers {
    shared {
        private let renderers IReadOnlyDictionary[string, IReplayReplyRenderer] = Create()

        internal func Find(wire string) IReplayReplyRenderer? ->
            if renderers.TryGetValue(wire, out let renderer) { renderer } else { nil }

        private func Create() IReadOnlyDictionary[string, IReplayReplyRenderer] {
            let byWire = Dictionary[string, IReplayReplyRenderer](StringComparer.Ordinal)
            AnthropicReplyRenderer.Register(byWire)
            return ReadOnlyDictionary[string, IReplayReplyRenderer](byWire)
        }
    }
}

// Retain generated IDs across requests; each request has its own normalization snapshot.
internal sealed class ReplayReplyConversation {
    private let ids Dictionary[string, string] = Dictionary[string, string](StringComparer.Ordinal)
    private let used HashSet[string] = HashSet[string](StringComparer.Ordinal)
    private let gate object = Object()
    private var next int32 = 0

    internal func ResolveCalls(calls IReadOnlyList[RecordedToolCall], live IReadOnlyDictionary[string, string],
                               style ToolCallIdStyle, prefix string, fresh Func[string]) []RecordedToolCall {
        lock gate {
            for pair in live {
                let _ = ids.TryAdd(pair.Value, pair.Key)
                let _ = used.Add(pair.Key)
            }
            next = Math.Max(next, ids.Count)
            let resolved = GC.AllocateArray[RecordedToolCall](calls.Count)
            for i in 0 ... calls.Count {
                let call = calls[i]
                if !ids.TryGetValue(call.Id, out var id) {
                    for {
                        id = if style == ToolCallIdStyle.Standard { prefix + fresh() }
                             else { WireToolCallIds.Indexed(call.Name, style, next) }
                        next++
                        if used.Add(id) { break }
                    }
                    ids.Add(call.Id, id)
                }
                resolved[i] = call with { Id = id }
            }
            return resolved
        }
    }
}

internal sealed class ReplayReplyExpansion {
    private let mapping ReplayRenderMappings
    private let replacements Dictionary[string, string] = Dictionary[string, string](StringComparer.Ordinal)
    private let agentIds Dictionary[string, string] = Dictionary[string, string](StringComparer.Ordinal)
    private let tokens Regex

    internal init(mappings ReplayRenderMappings) {
        mapping = mappings
        replacements.Add(ReplayPlaceholders.Workdir, mappings.WorkingDirectory)
        replacements.Add(ReplayPlaceholders.Shell, mappings.ShellToolName)
        replacements.Add(ReplayPlaceholders.ReadShell, mappings.ReadShellToolName)
        for pair in mappings.Normalization.AgentIds {
            let _ = agentIds.TryAdd(pair.Value, pair.Key)
        }
        let placeholders = string.Join("|", []string{Regex.Escape(ReplayPlaceholders.Workdir),
            Regex.Escape(ReplayPlaceholders.Shell), Regex.Escape(ReplayPlaceholders.ReadShell)})
        tokens = Regex(placeholders, RegexOptions.CultureInvariant)
    }

    internal func Text(text string) string -> tokens.Replace(text, match -> replacements[match.Value])

    internal func ToolName(name string) string ->
        if name == ReplayPlaceholders.Shell { mapping.ShellToolName }
        else if name == ReplayPlaceholders.ReadShell { mapping.ReadShellToolName } else { name }

    internal func JsonOrText(text string) string -> ReplayJson.TransformStringValues(text, Text, decodeNestedJson: true)

    internal func FunctionArguments(name string, arguments string) string {
        if name is not ("read_agent" or "write_agent") ||
            !ReplayJson.TryParseJson(arguments, out let parsed) || parsed is not JsonObject fields {
            return JsonOrText(arguments)
        }
        // Agent ID fields are opaque: match their original values and do not expand placeholders inside them.
        var changed = false
        let keys = List[string]()
        for pair in fields { keys.Add(pair.Key) }
        for key in keys {
            let value = fields[key]
            if key == "agent_id" {
                if let id = ResolveAgentId(value) {
                    fields[key] = id
                    changed = true
                }
            } else if key == "agent_ids" {
                if value is JsonArray ids {
                    for i in 0 ... ids.Count {
                        if let id = ResolveAgentId(ids[i]) {
                            ids[i] = id
                            changed = true
                        }
                    }
                }
            } else if ReplayJson.TryGetString(value, out let text) {
                let expanded = JsonOrText(text)
                if expanded != text {
                    fields[key] = JsonValue.Create(expanded)
                    changed = true
                }
            } else if ReplayJson.TransformStringsInJson(value, JsonOrText) {
                changed = true
            }
        }
        return if changed { ReplayJson.WriteCompact(fields) } else { arguments }
    }

    private func ResolveAgentId(value JsonNode?) JsonNode? ->
        if ReplayJson.TryGetString(value, out let alias) && agentIds.TryGetValue(alias, out let id) && id != alias {
            JsonValue.Create(id)
        } else { nil }
}

internal shared class ReplayReplyDeltas {
    internal func Split(text string) IEnumerable[string] {
        let parts = List[string]()
        var offset = 0
        while offset < text.Length {
            var count = Math.Min(64, text.Length - offset)
            let end = offset + count
            if end < text.Length && char.IsHighSurrogate(text[end - 1]) && char.IsLowSurrogate(text[end]) {
                count--
            }
            parts.Add(text.Substring(offset, count))
            offset += count
        }
        return parts
    }

    internal func RetryAfter(seconds float64?) string? {
        guard let value = seconds else { return nil }
        if value == 0.0 { return "0" }
        let text = value.ToString("R", CultureInfo.InvariantCulture)
        if !text.Contains('E') { return text }
        let (negative, digits, exponent) = YamlNumbers.DecomposeDecimal(text)
        let point = digits.Length + int32(exponent)
        let decimal = if point <= 0 { "0." + System.String('0', -point) + digits }
            else if point >= digits.Length { digits + System.String('0', point - digits.Length) }
            else { digits.Insert(point, ".") }
        return if negative { "-" + decimal } else { decimal }
    }
}
