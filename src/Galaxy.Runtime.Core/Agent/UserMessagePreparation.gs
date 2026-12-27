package Galaxy.Runtime.Core

import Galaxy.Base.Strings
import Galaxy.Contracts
import Galaxy.Runtime.Core.Agent
import Galaxy.Runtime.Core.Events
import Galaxy.Runtime.Core.Providers
import System
import System.Buffers
import System.Collections.Generic
import System.Collections.Immutable
import System.Globalization
import System.Text
import System.Text.Json
import System.Threading
import System.Threading.Tasks

internal data class UserMessageModel(Route ProviderRoute, CatalogMimeTypes ImmutableArray[string], Vision bool? = nil)

internal data class UserMessageRunIdentity(InteractionId string, AgentTaskId string)

internal data class UserMessagePreparationHooks(
    UserPromptSubmitted Func[UserMessageRunIdentity, SendMessageOptions, Task[string]]? = nil,
    UserPromptTransformed Func[UserMessageRunIdentity, string, Task[string]]? = nil,
    SessionStart Func[UserMessageRunIdentity, Task]? = nil)

internal sealed class UserMessagePreamble {
    internal var Cwd string?
    internal var Notices UserMessageChangeNotices = UserMessageChangeNotices()
    internal var Reminders UserMessageReminders = UserMessageReminders()
}

internal sealed class UserMessagePreparation(clock TimeProvider, hooks UserMessagePreparationHooks? = nil,
    producers ImmutableArray[Func[UserMessagePreamble, Task]] = default(ImmutableArray[Func[UserMessagePreamble, Task]]),
    localFiles Func[string, IWorkspaceFiles?]? = nil) {
    private var previousCwd string?
    private var previousModel string?

    internal async func EmitUsersAsync(work TurnRunWork, identity UserMessageRunIdentity, cwd string?, model string?,
                                     userModel UserMessageModel?, writer SessionEventCore.RunWriter,
                                     token CancellationToken) Task {
        if work.ContinuationRun { return }
        let batch = work.Input?.Item as FifoItem.Messages
        let message = work.Input?.Item as FifoItem.Message
        let items = if batch != nil { batch.Items } else if message != nil {
            ImmutableArray.Create(QueuedBatchMessage(message.MessageId, SendRequests.ReadAdmittedMessage(message.ParamsJson)))
        } else { ImmutableArray[QueuedBatchMessage].Empty }
        if items.IsEmpty { return }

        let prompts = List[string](items.Length)
        for item in items {
            if let submit = hooks?.UserPromptSubmitted {
                let finalPrompt = await submit(identity, item.Options).ConfigureAwait(false)
                prompts.Add(finalPrompt)
            } else { prompts.Add(item.Options.Prompt) }
        }

        let preamble = Preamble(cwd, model, work.AgentId == nil, writer)
        if !producers.IsDefaultOrEmpty {
            for produce in producers { await produce(preamble).ConfigureAwait(false) }
        }

        let clientTurnId = batch?.TurnClientTurnId ?? work.Input?.TurnOptions?.ClientTurnId
        let delivery = if message?.Delivery == FifoDelivery.Idle { "idle" } else { "queued" }
        let turn = work.Config.FirstTurn.ToString(CultureInfo.InvariantCulture)
        for i in 0 ... items.Length {
            let item = items[i]
            let primary = i == items.Length - 1
            let staged = if let files = localFiles, let attachments = item.Options.Attachments {
                await AttachmentImageStage.PrepareAsync(attachments, files, token).ConfigureAwait(false)
            } else { nil }
            let options = if staged == nil { item.Options } else { item.Options with { Attachments = staged.Attachments } }
            let route = NativeDocumentRouting.Plan(options.Attachments, userModel)
            let reminders = preamble.Reminders with {
                Image = if userModel?.Vision == true && AttachmentImageStage.HasImage(options.Attachments) {
                    "The images the user referred to accompany this message, in the order the user named them."
                } else { preamble.Reminders.Image },
                NativeDocument = if route.Supported.Count != 0 {
                    "Read any attached documents directly before answering. Do not call tools merely to read an attached document; its contents are already available in this message."
                } else { preamble.Reminders.NativeDocument }
            }
            var transformed = if primary {
                UserMessageTemplate.Primary(prompts[i], item.Options.Attachments, preamble.Cwd, clock,
                    preamble.Notices, reminders)
            } else { UserMessageTemplate.PrecedingBatch(prompts[i], item.Options.Attachments, preamble.Cwd, i == 0) }
            if primary {
                if let transform = hooks?.UserPromptTransformed {
                    transformed = await transform(identity, transformed).ConfigureAwait(false)
                }
            }
            let builder = UserMessageEventBuilder(item.Options.DisplayText)
                .WithMessageId(item.MessageId).WithTransformedContent(transformed).WithSource(item.Options.Source)
                .WithClientTurnId(clientTurnId).WithInteractionId(identity.InteractionId).WithTurnId(turn)
                .WithAgentMode(work.AgentMode).WithDelivery(delivery)
                .WithSupportedNativeDocumentMimeTypes(route.Supported).WithNativeDocumentPathFallbackPaths(route.FallbackPaths)
            if staged != nil {
                for asset in staged.Assets {
                    await writer.EnsureImageAssetAsync(asset, work.AgentId).ConfigureAwait(false)
                }
            }
            let recorded = await writer.EmitAsync(EventEmission(builder.EventType, Payload(builder, options),
                AgentId: work.AgentId)).ConfigureAwait(false)
            if recorded == nil { throw EventEmissionException("User message could not be recorded.") }
        }
    }

    internal func SessionStartAsync(identity UserMessageRunIdentity) Task ->
        if let start = hooks?.SessionStart { start(identity) } else { Task.CompletedTask }

    internal func Complete(cwd string?, model string?, root bool) {
        if root {
            previousCwd = cwd
            previousModel = model
        }
    }

    private func Preamble(cwd string?, model string?, root bool, writer SessionEventCore.RunWriter) UserMessagePreamble {
        let result = UserMessagePreamble{Cwd: cwd}
        if !root { return result }
        let priorCwd = previousCwd
        let priorModel = previousModel
        if !string.IsNullOrEmpty(priorCwd) && !string.IsNullOrEmpty(cwd) && priorCwd != cwd {
            result.Notices = result.Notices with { WorkingDirectory = Notice("working_directory_changed", StringKeys.S18_002,
                "previous cwd", priorCwd, "new cwd", cwd, writer) }
        }
        if !string.IsNullOrEmpty(priorModel) && !string.IsNullOrEmpty(model) && priorModel != model {
            result.Notices = result.Notices with { Model = Notice("tools_changed_notice", StringKeys.S18_001,
                "previous model", priorModel, "new model", model, writer) }
        }
        return result
    }

    private func Notice(tag string, key string, previousSlot string, previous string, currentSlot string, current string,
                        writer SessionEventCore.RunWriter) string {
        let body = InterfaceStrings.Format(key, []StringSlot{StringSlot(previousSlot, Escape(writer.RedactPreparationText(previous))),
            StringSlot(currentSlot, Escape(writer.RedactPreparationText(current)))})
        return "<$tag>\n$body\n</$tag>"
    }

    private func Escape(value string) string {
        let result = StringBuilder()
        for character in value {
            let _ = result.Append(switch character {
                case '&': "&amp;"
                case '<': "&lt;"
                case '>': "&gt;"
                case '`': "&#96;"
                case '"': "&quot;"
                case '\'': "&apos;"
                case '\n': "\\n"
                case '\r': "\\r"
                case _ when char.IsControl(character): "\\u" + int32(character).ToString("x4", CultureInfo.InvariantCulture)
                default: character.ToString()
            })
        }
        return result.ToString()
    }

    private func Payload(builder UserMessageEventBuilder, message SendMessageOptions) JsonElement {
        // Preserve attachment metadata and the runtime-owned shape marker without re-reading paths.
        let buffer = ArrayBufferWriter[uint8]()
        using let writer = Utf8JsonWriter(buffer, JsonWriterOptions{MaxDepth: EventCoreLimits.RecordNesting})
        writer.WriteStartObject()
        for field in builder.BuildRawData().EnumerateObject() { field.WriteTo(writer) }
        message.WriteAttachmentData(writer)
        writer.WriteEndObject()
        writer.Flush()
        return JsonElement.Parse(buffer.WrittenSpan, JsonDocumentOptions{MaxDepth: EventCoreLimits.RecordNesting})
    }
}

internal data class NativeDocumentPlan(Supported List[string], FallbackPaths List[string])

internal shared class NativeDocumentRouting {
    internal func Plan(attachments JsonElement?, model UserMessageModel?) NativeDocumentPlan {
        let catalog = HashSet[string](StringComparer.OrdinalIgnoreCase)
        if model != nil && !model.CatalogMimeTypes.IsDefaultOrEmpty { catalog.UnionWith(model.CatalogMimeTypes) }
        let supported = List[string]()
        if model != nil {
            for mime in model.Route.NativeDocumentTypes {
                if catalog.Contains(mime) { supported.Add(mime) }
            }
            supported.Sort(StringComparer.Ordinal)
        }
        let native = HashSet[string](supported, StringComparer.OrdinalIgnoreCase)
        let fallback = List[string]()
        let seen = HashSet[string](StringComparer.Ordinal)
        if let items = attachments {
            for item in items.EnumerateArray() {
                if ProjectionField.Text(item, "type") != "file" { continue }
                let path = ProjectionField.Text(item, "path")
                if string.IsNullOrEmpty(path) { continue }
                let mime = ProjectionField.Text(item, "mimeType")
                // An extension flags a possible PDF for fallback reporting; it cannot establish its MIME type.
                let document = if mime != nil { !mime.StartsWith("image/", StringComparison.OrdinalIgnoreCase) }
                               else { path.EndsWith(".pdf", StringComparison.OrdinalIgnoreCase) }
                let frozen = ProjectionField.Text(item, "taggedFilesEntry")
                let asset = ProjectionField.Text(item, "assetId")
                if document && (mime == nil || !native.Contains(mime) || string.IsNullOrEmpty(asset) ||
                    !string.IsNullOrEmpty(frozen)) && seen.Add(path) { fallback.Add(path) }
            }
        }
        return NativeDocumentPlan(supported, fallback)
    }
}
