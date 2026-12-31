package Galaxy.Runtime.Core.Prompts

import Galaxy.Base.Strings
import Galaxy.Base.Tools
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Globalization
import System.Text
import System.Text.Json

internal data class PromptSegment(Segment string, Separator string, Content string)

internal data class SystemPromptResult(SystemMessage string, SemanticSystemMessage string,
    Segments ImmutableArray[PromptSegment], CustomizationWarnings ImmutableArray[string],
    RenderedCustomInstructions string? = nil, SandboxGuidance string? = nil, PlanModeInstructions string? = nil,
    AutopilotModeInstructions string? = nil, CustomizationPhase string? = nil, TransformContents JsonElement? = nil)

internal shared class SystemPromptAssembler {
    internal func Assemble(input SystemPromptInput) SystemPromptResult {
        if input.Mode != "append" {
            throw NotSupportedException("Only append system prompts are supported.")
        }

        let segments = List[PromptSegment]()
        AddIdentity(segments, input)
        AddCodeChangeInstructions(segments, nil)
        AddSection(segments, "dynamic_guidelines", nil)
        // Reserve the static-prefix boundary without emitting deferred sandbox guidance.
        Add(segments, "environment_limitations", ModelVisibleTags.Wrap(ModelVisibleTags.EnvironmentLimitations, ""), "\n\n")
        if let blocks = input.ToolInstructionBlocks {
            AddSection(segments, "tool_intro", PromptStrings.Get(PromptStrings.ToolInstructionsIntro))
            let content = if blocks.Length == 0 { "" } else { "\n" + blocks + "\n" }
            Add(segments, "tool_instructions", ModelVisibleTags.Wrap(ModelVisibleTags.Tools, content), "\n")
        }
        AddSection(segments, "custom_instructions", nil)
        if let runtimeInstructions = input.SystemMessageContent {
            AddSection(segments, "host_system_message_content", PromptWhitespace.Trim(runtimeInstructions))
        }
        AddSection(segments, "selected_agent_instructions", nil)
        AddSection(segments, "final_instructions", nil)
        return Finish(segments)
    }

    private func AddIdentity(segments List[PromptSegment], input SystemPromptInput) {
        Add(segments, "identity_preamble", PromptStrings.Get(PromptStrings.Preamble), " ")
        let interaction = if input.HasInteractiveMode { PromptStrings.Interactive } else { PromptStrings.NonInteractive }
        Add(segments, "interaction_mode", PromptStrings.Get(interaction), "\n")
        Add(segments, "tone_and_style", nil, "\n\n")
        Add(segments, "search_and_delegation", nil, "\n\n")
        Add(segments, "tool_efficiency", nil, "\n\n")
        if let version = input.Version {
            if version.Length > 0 {
                Add(segments, "version_information",
                    ModelVisibleTags.Wrap(ModelVisibleTags.VersionInformation, "Version number: " + PromptXml.Text(OneLine(version))), "\n\n")
            }
        }
        if let model = input.ModelId {
            if model.Length > 0 {
                Add(segments, "model_information", RenderModel(model, input.ModelDisplayName), "\n\n")
            }
        }
        if input.EnableEnvironmentContext {
            // Reserve the opt-in block without emitting platform facts or instructions yet.
            Add(segments, "environment_context", ModelVisibleTags.Wrap(ModelVisibleTags.EnvironmentContext, ""), "\n\n")
        }
        Add(segments, "identity_task_instructions", PromptStrings.Get(PromptStrings.TaskInstructions), "\n")
        if segments.Count > 0 {
            let index = segments.Count - 1
            let last = segments[index]
            segments[index] = PromptSegment(last.Segment, last.Separator + "\n", last.Content)
        }
    }

    private func AddCodeChangeInstructions(segments List[PromptSegment], content string?) {
        if content != nil && content.Length > 0 {
            Add(segments, "code_change_instructions",
                ModelVisibleTags.Wrap(ModelVisibleTags.CodeChangeInstructions, content), "\n")
        }
    }

    private func AddSection(segments List[PromptSegment], id string, content string?) {
        if content != nil && content.Length > 0 {
            Add(segments, id, content, "\n")
        }
    }

    private func Add(segments List[PromptSegment], id string, content string?, separator string) {
        if content != nil && content.Length > 0 {
            segments.Add(PromptSegment(id, separator, content))
        }
    }

    private func Finish(segments List[PromptSegment]) SystemPromptResult {
        let buffer = StringBuilder()
        for segment in segments { let _ = buffer.Append(segment.Content).Append(segment.Separator) }
        let raw = buffer.ToString()
        let semantic = PromptWhitespace.Trim(raw)
        let trimmed = ImmutableArray.CreateBuilder[PromptSegment]()
        if semantic.Length != 0 {
            let start = raw.IndexOf(semantic, StringComparison.Ordinal)
            let end = start + semantic.Length
            var offset = 0
            for segment in segments {
                let contentEnd = offset + segment.Content.Length
                let segmentEnd = contentEnd + segment.Separator.Length
                let content = Intersection(raw, offset, contentEnd, start, end)
                let separator = Intersection(raw, contentEnd, segmentEnd, start, end)
                if content.Length != 0 || separator.Length != 0 {
                    trimmed.Add(PromptSegment(segment.Segment, separator, content))
                }
                offset = segmentEnd
            }
        }
        return SystemPromptResult(semantic, semantic, trimmed.ToImmutable(), ImmutableArray[string].Empty)
    }

    private func Intersection(raw string, from int32, to int32, start int32, end int32) string {
        let lower = Math.Max(from, start)
        let upper = Math.Min(to, end)
        return if lower < upper { raw.Substring(lower, upper - lower) } else { "" }
    }

    private func RenderModel(id string, displayName string?) string {
        let name = OneLine(if string.IsNullOrEmpty(displayName) { id } else { displayName }, 80)
        let safeId = OneLine(id)
        return ModelVisibleTags.Wrap(ModelVisibleTags.ModelInformation,
            "Powered by " + ModelVisibleTags.Start(ModelVisibleTags.Model) +
            "name=\"${PromptXml.Attribute(name)}\" id=\"${PromptXml.Attribute(safeId)}\" />.\n" +
            "When asked which model is running, give both its display name and model ID. " +
            "For example: \"I'm running ${PromptXml.Text(name)} (${PromptXml.Text(safeId)}).\" " +
            "If the model changed during this conversation, mention the switch and identify the current model.")
    }

    private func OneLine(text string, limit int32 = int32.MaxValue) string {
        let result = StringBuilder()
        var count = 0
        for rune in text.EnumerateRunes() {
            if count == limit { break }
            count++
            let category = Rune.GetUnicodeCategory(rune)
            let unsafeCategory = category is UnicodeCategory.Control or UnicodeCategory.Format or
                UnicodeCategory.LineSeparator or UnicodeCategory.ParagraphSeparator
            let _ = result.Append(if unsafeCategory || rune.Value == 0xfffe || rune.Value == 0xffff {
                " "
            } else { rune.ToString() })
        }
        return result.ToString()
    }
}
