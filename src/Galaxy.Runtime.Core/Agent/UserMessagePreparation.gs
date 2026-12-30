package Galaxy.Runtime.Core

import Galaxy.Base.Strings
import Galaxy.Contracts
import Galaxy.Runtime.Core.Agent
import Galaxy.Runtime.Core.Events
import Galaxy.Runtime.Core.PromptPreparation
import Galaxy.Runtime.Core.Prompts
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
    authorizedImageFiles Func[string, IWorkspaceFiles?]? = nil,
    documentStage NativeDocumentStage? = nil) {
    private var previousCwd string?
    private var previousModel string?
    private let documents NativeDocumentStage = documentStage ?? NativeDocumentStage()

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
            token.ThrowIfCancellationRequested()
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
            token.ThrowIfCancellationRequested()
            let item = items[i]
            let primary = i == items.Length - 1
            let record Func[StagedAttachmentAsset, Task] = asset -> writer.EnsureAttachmentAssetAsync(asset, work.AgentId)
            let supported = NativeDocumentRouting.Supported(userModel)
            let native = await documents.PrepareAsync(item.Options.Attachments, supported, record, token).ConfigureAwait(false)
            let staged = if let files = authorizedImageFiles, let attachments = native.Attachments {
                await AttachmentImageStage.PrepareAsync(attachments,
                    path -> if native.FallbackPaths.Contains(path) { nil } else { files(path) },
                    record, token).ConfigureAwait(false)
            } else { nil }
            let options = item.Options with { Attachments = staged?.Attachments ?? native.Attachments }
            let reminders = preamble.Reminders with {
                Image = if userModel?.Vision == true &&
                    ConversationAttachments.HasImage(options.Attachments, writer.AttachmentAssets, native.FallbackPaths) {
                    "The images the user referred to accompany this message, in the order the user named them."
                } else { nil },
                NativeDocument = if supported.Count != 0 {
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
                .WithSupportedNativeDocumentMimeTypes(supported).WithNativeDocumentPathFallbackPaths(native.FallbackPaths)
            let emission = EventEmission(builder.EventType, Payload(builder, options), AgentId: work.AgentId) with {
                UserSlot = if primary { RequestSlot.D5 } else { RequestSlot.D1 }
            }
            let recorded = await writer.EmitCompletionAsync(emission, token).ConfigureAwait(false)
            if recorded == nil { throw EventEmissionException("User message could not be recorded.") }
        }
    }

    // Steering gets no preamble and no prompt hooks; its model text is the selection block and the prompt.
    internal async func EmitSteeringAsync(entry ImmediateEntry, interactionId string, turnId string, agentMode string?,
                                          cwd string?, writer SessionEventCore.RunWriter, token CancellationToken) Task {
        let message = entry.Options.Message
        let transformed = UserMessageTemplate.Steering(message.Prompt, message.Attachments, cwd)
        let builder = UserMessageEventBuilder(message.DisplayText)
            .WithMessageId(entry.MessageId)
            .WithTransformedContent(if transformed != message.Prompt || message.DisplayPrompt != nil { transformed } else { nil })
            .WithSource(message.Source).WithClientTurnId(entry.Options.Options.ClientTurnId)
            .WithInteractionId(interactionId).WithTurnId(turnId).WithAgentMode(agentMode).WithDelivery("steering")
        let emission = EventEmission(builder.EventType, Payload(builder, message)) with { UserSlot = RequestSlot.F1 }
        let recorded = await writer.EmitCompletionAsync(emission, token).ConfigureAwait(false)
        if recorded == nil { throw EventEmissionException("User message could not be recorded.") }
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
            result.Notices = result.Notices with { WorkingDirectory = ModelVisibleTags.Block(ModelVisibleTags.WorkingDirectoryChanged,
                NoticeBody(StringKeys.S18_002, "previous cwd", priorCwd, "new cwd", cwd, writer)) }
        }
        if !string.IsNullOrEmpty(priorModel) && !string.IsNullOrEmpty(model) && priorModel != model {
            result.Notices = result.Notices with { Model = ModelVisibleTags.Block(ModelVisibleTags.ToolsChangedNotice,
                NoticeBody(StringKeys.S18_001, "previous model", priorModel, "new model", model, writer)) }
        }
        return result
    }

    private func NoticeBody(key string, previousSlot string, previous string, currentSlot string, current string,
                            writer SessionEventCore.RunWriter) string ->
        InterfaceStrings.Format(key, []StringSlot{StringSlot(previousSlot, Escape(writer.RedactPreparationText(previous))),
            StringSlot(currentSlot, Escape(writer.RedactPreparationText(current)))})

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
        // Preserve the prepared attachments and their rendering version without re-reading paths.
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

internal shared class NativeDocumentRouting {
    internal func Supported(model UserMessageModel?) List[string] {
        let catalog = HashSet[string](StringComparer.OrdinalIgnoreCase)
        if model != nil && !model.CatalogMimeTypes.IsDefaultOrEmpty { catalog.UnionWith(model.CatalogMimeTypes) }
        let supported = List[string]()
        if model != nil {
            for mime in model.Route.NativeDocumentTypes {
                if catalog.Contains(mime) { supported.Add(mime) }
            }
            supported.Sort(StringComparer.Ordinal)
        }
        return supported
    }
}
