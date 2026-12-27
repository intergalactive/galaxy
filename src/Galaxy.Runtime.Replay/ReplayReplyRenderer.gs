package Galaxy.Runtime.Replay

import Galaxy.Base.Ids
import Galaxy.Base.Replay
import System
import System.Collections.Generic
import System.Collections.ObjectModel
import System.Globalization
import System.Linq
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
                                       Conversation ReplayReplyConversation, IdStyle ToolCallIdStyle = ToolCallIdStyle.Standard)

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
    private let tokens Regex

    internal init(mappings ReplayRenderMappings) {
        mapping = mappings
        replacements.Add(ReplayPlaceholders.Workdir, mappings.WorkingDirectory)
        replacements.Add(ReplayPlaceholders.Shell, mappings.ShellToolName)
        replacements.Add(ReplayPlaceholders.ReadShell, mappings.ReadShellToolName)
        let agents = List[string]()
        for pair in mappings.Normalization.AgentIds {
            if pair.Value != "" && replacements.TryAdd(pair.Value, pair.Key) {
                agents.Add(Regex.Escape(pair.Value))
            }
        }
        let placeholders = string.Join("|", []string{Regex.Escape(ReplayPlaceholders.Workdir),
            Regex.Escape(ReplayPlaceholders.Shell), Regex.Escape(ReplayPlaceholders.ReadShell)})
        tokens = Regex(if agents.Count == 0 { placeholders } else {
            placeholders + "|(?<![\\w-])(?:" + string.Join("|", agents.OrderByDescending(alias -> alias.Length)) + ")(?![\\w-])"
        }, RegexOptions.CultureInvariant)
    }

    internal func Text(text string) string -> tokens.Replace(text, match -> replacements[match.Value])

    internal func ToolName(name string) string ->
        if name == ReplayPlaceholders.Shell { mapping.ShellToolName }
        else if name == ReplayPlaceholders.ReadShell { mapping.ReadShellToolName } else { name }

    internal func JsonOrText(text string) string -> ReplayJson.TransformOrderedToolStrings(text, Text)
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

    internal func RetryAfter(seconds float64?) string? ->
        if let value = seconds { value.ToString("R", CultureInfo.InvariantCulture) } else { nil }
}
