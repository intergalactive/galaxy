package Galaxy.Runtime.Core.Providers

import Galaxy.Runtime.Core
import Galaxy.Runtime.Core.Events
import Galaxy.Runtime.Core.PromptPreparation
import Galaxy.Base.Redaction
import Galaxy.Base.Tokens
import System
import System.Collections.Concurrent
import System.Collections.Generic
import System.Collections.Immutable
import System.Net.Http
import System.Text.Json
import System.Text.Json.Nodes
import System.Threading
import System.Threading.Tasks

internal data class ProviderAttemptMetadata(CallId string, CorrelationId string, RequestId string,
                                           ApiEndpoint string, Transport string, InteractionType string,
                                           ReasoningEffort string?, Effort string?, SeedSent bool)

internal enum ProviderAttemptMode { Generation, MessagesCacheKeepAlive }

internal data class ProviderReasoningOptions(Effort CatalogEffort? = nil, Summary ReasoningSummary? = nil,
                                             DisableThinking bool = false, EffectiveEffort CatalogEffort? = nil)

internal sealed class ProviderAttempt(metadata ProviderAttemptMetadata, url Uri, method HttpMethod,
                                      headers []FetchHeader, body []uint8,
                                      canonicalBody JsonElement,
                                      send Func[Uri, HttpMethod, []FetchHeader, []uint8, CancellationToken,
                                                FetchCancellation.Registration?, ModelDispatchState?,
                                                bool, FetchHeader?, Task[ProviderHttpResponse]], inlineSystemIndices ([]int32)? = nil,
                                      dispatchState ModelDispatchState? = nil, projectedTools JsonElement = default(JsonElement),
                                      hasBinaryParts bool = false, originalInput JsonElement = default(JsonElement),
                                      freshConnection bool = false, imageParts int32 = 0,
                                      preparedCredential FetchHeader? = nil, originalMessages ImmutableList[CanonicalMessage]? = nil,
                                      sentBinding bool = false, chatProjection ChatRequestProjection? = nil,
                                      sentThinkingControl ChatThinkingControl = ChatThinkingControl.None) {
    internal let Metadata ProviderAttemptMetadata = metadata
    internal let Url Uri = url
    internal let Method HttpMethod = method
    internal let CanonicalBody JsonElement = canonicalBody
    internal prop SystemPrefixLength int32 -> HistoryPreparation.SystemPrefixLength(CanonicalBody)
    internal prop WireBody ReadOnlyMemory[uint8] -> body.AsMemory()
    internal prop BodyLength int32 -> body.Length
    internal let InlineSystemIndices ([]int32)? = inlineSystemIndices
    internal let ProjectedTools JsonElement = projectedTools
    internal let HasBinaryParts bool = hasBinaryParts
    internal let ImageParts int32 = imageParts
    internal let Input JsonElement = originalInput
    internal let Messages ImmutableList[CanonicalMessage]? = originalMessages
    internal let SentThinkingBinding bool = sentBinding
    internal let ChatProjection ChatRequestProjection? = chatProjection
    internal let SentThinkingControl ChatThinkingControl = sentThinkingControl
    private var opened int32

    internal func OpenAsync(token CancellationToken, registration FetchCancellation.Registration? = nil) Task[ProviderHttpResponse] {
        token.ThrowIfCancellationRequested()
        if Interlocked.Exchange(ref opened, 1) != 0 { throw InvalidOperationException("The provider attempt has already started.") }
        return send(Url, Method, headers, body, token, registration, dispatchState, freshConnection, preparedCredential)
    }

    internal func Repeat(state ModelDispatchState?, credential FetchHeader?) ProviderAttempt {
        let requestId = Guid.NewGuid().ToString("N")
        let repeatedHeaders = Array.ConvertAll(headers, header -> if string.Equals(header.Name, "X-Request-Id",
            StringComparison.OrdinalIgnoreCase) { FetchHeader(header.Name, requestId) } else { header })
        return ProviderAttempt(Metadata with { RequestId = requestId, CorrelationId = Guid.NewGuid().ToString("N") },
            Url, Method, repeatedHeaders, body, CanonicalBody, send, InlineSystemIndices, state, ProjectedTools,
            HasBinaryParts, Input, freshConnection: true, imageParts: ImageParts, preparedCredential: credential,
            originalMessages: Messages, sentBinding: SentThinkingBinding, chatProjection: ChatProjection,
            sentThinkingControl: SentThinkingControl)
    }
}

internal sealed class ProviderTurn(route ProviderRoute, model ModelIdentity, maxOutputTokens float64?,
                                   converter IProviderConverter, client ProviderHttpClient, provider ProviderInstance,
                                   endpoint DispatchEndpoint, userAgent ProviderUserAgent, policy ResolvedModelPolicy,
                                   estimator ModelTokenEstimator, replay bool, historyOptions HistoryPreparationOptions,
                                   anthropicBudget int32?,
                                   rejectedThinkingBindings ConcurrentDictionary[(ProviderKey, string), bool],
                                   redaction RedactionFilter? = nil, modelDisplayName string? = nil,
                                   maxPromptTokens int64? = nil, replayProxy ModelReplayProxy? = nil,
                                   thinkingControls ChatThinkingControlSupport? = nil, replayRun ModelReplayRun? = nil) : IDisposable {
    internal let Route ProviderRoute = route
    internal let Model ModelIdentity = model
    internal let MaxOutputTokens float64? = maxOutputTokens
    internal let Converter IProviderConverter = converter
    internal let Policy ResolvedModelPolicy = policy
    internal let HistoryOptions HistoryPreparationOptions = historyOptions
    internal let Redaction RedactionFilter? = redaction
    internal prop ErrorRedaction RedactionFilter -> provider.Configuration.Redaction
    internal prop Origin ProviderOrigin -> provider.Configuration.Origin
    internal prop Kind ProviderKind -> provider.Configuration.Binding.Kind
    internal prop BaseUrl string -> provider.Configuration.BaseUrl
    internal prop ProviderName string -> provider.Configuration.ProviderName ?? provider.Key.Id
    internal prop ModelProvider string -> provider.Configuration.ModelProvider
    internal prop ProviderType string -> provider.Configuration.Type
    internal let ModelDisplayName string? = modelDisplayName
    internal let MaxPromptTokens int64? = maxPromptTokens
    internal let ReplayProxy ModelReplayProxy? = replayProxy
    internal let ReplayRun ModelReplayRun? = replayRun
    private let callId string = Guid.NewGuid().ToString("N")
    private let chatThinking ChatThinkingControlSupport = thinkingControls ?? ChatThinkingControlSupport()
    private var turnClient ProviderHttpClient? = client
    private var credentialRefreshAttempted bool
    private var refreshedCredential AcquiredProviderCredential?
    internal prop Client ProviderHttpClient? -> Volatile.Read(in turnClient)

    internal func EstimateTokens(canonicalRequest JsonElement, sampleBudget int32 = 0) ModelTokenEstimate ->
        estimator.Count(canonicalRequest, sampleBudget)

    internal func CountTokensAsync(canonicalRequest JsonElement, providerCount Func[Task[int64]]? = nil) Task[int64] ->
        if replay || providerCount == nil { CountLocalAsync(canonicalRequest) }
        else { providerCount() }

    private async func CountLocalAsync(canonicalRequest JsonElement) Task[int64] {
        let warmup = O200kTokenizer.WarmUp()
        await warmup.ConfigureAwait(false)
        return EstimateTokens(canonicalRequest).Estimate
    }

    internal func ObserveUsage(count TokenCount, usage ProviderReportedUsage?, providerSubInference bool) {
        estimator.Observe(count, usage?.InputTokens, providerSubInference)
    }

    internal func RecordThinkingBindingRejection() {
        rejectedThinkingBindings[(provider.Key, Model.WireModel)] = true
    }

    internal func RecordThinkingControlRejection(control ChatThinkingControl) {
        chatThinking.Reject(ThinkingServer, control)
    }

    private prop ThinkingServer string ->
        ChatThinkingControlSupport.ServerIdentity(provider.Configuration.BaseUrl, provider.Configuration.ServerKind)

    internal func RefreshCredentialAsync(token CancellationToken) Task[AcquiredProviderCredential?] {
        if replay || provider.Configuration.ApiKeyCommand == nil { return Task.FromResult[AcquiredProviderCredential?](nil) }
        let active = RequireClient()
        let refreshed = Interlocked.Exchange(ref refreshedCredential, nil)
        return if refreshed != nil { Task.FromResult[AcquiredProviderCredential?](refreshed) }
            else { active.AcquireAsync(provider.Configuration, endpoint.Resolve(provider.ResolveBaseUrl()), token) }
    }

    internal func PrepareHistory(request JsonElement, conversation SessionEventCore.RunConversation?) JsonElement ->
        PrepareHistory(request, conversation, nil)

    internal func PrepareHistory(request JsonElement, conversation SessionEventCore.RunConversation?,
                                 reasoning ProviderReasoningOptions?, prompt PreparedPromptContext? = nil,
                                 omitHistoricalBinaries bool = false, onBinaryRemoval Action[int32]? = nil,
                                 sizeShape RequestHistoryShape? = nil, resizeImage Func[ImagePart, ImagePart?]? = nil,
                                 inspectRemovableBinaries Action[int32]? = nil) JsonElement ->
        BuildHistory(request, RequestMessages(request, conversation, prompt), reasoning, prompt, omitHistoricalBinaries,
            onBinaryRemoval, sizeShape, resizeImage, inspectRemovableBinaries)

    internal func RequestMessages(request JsonElement, conversation SessionEventCore.RunConversation?,
                                  prompt PreparedPromptContext?) ImmutableList[CanonicalMessage]? ->
        HistoryPreparation.RequestMessages(request, conversation, prompt?.ModelContent, SystemMessages)

    internal func BuildHistory(request JsonElement, messages ImmutableList[CanonicalMessage]?,
                               reasoning ProviderReasoningOptions?, prompt PreparedPromptContext?,
                               omitHistoricalBinaries bool, onBinaryRemoval Action[int32]?,
                               sizeShape RequestHistoryShape?, resizeImage Func[ImagePart, ImagePart?]?,
                               inspectRemovableBinaries Action[int32]?) JsonElement {
        let validation = if Route.ClientKind == ClientKind.Anthropic {
            AnthropicRequest.PrepareHistoryValidation(request, WireOptions(reasoning, true, true, nil))
        } else { nil }
        let options = if validation == nil && !omitHistoricalBinaries && sizeShape == nil && inspectRemovableBinaries == nil {
            HistoryOptions
        } else {
            HistoryOptions with { ValidateToolHistory = validation, OmitHistoricalBinaries = omitHistoricalBinaries,
                OnBinaryRemoval = onBinaryRemoval, SizeShape = sizeShape, ResizeImage = resizeImage,
                InspectRemovableBinaries = inspectRemovableBinaries }
        }
        let documents = Route.ToolResultDocumentTypes
        let projected = if documents.Contains(ViewPdf.MimeType) { messages }
            else { messages?.ConvertAll(message -> ToolResultProjection.ForRoute(message, documents)) }
        return HistoryPreparation.BuildRequest(request, projected, options, prompt?.Tools ?? default(JsonElement))
    }

    private prop SystemMessages SystemMessageKind ->
        if Converter.SystemMessages != SystemMessageKind.Unspecified { Converter.SystemMessages } else { Route.SystemMessages }

    internal func EndsWithFinalReply(request JsonElement, context TurnAttemptContext) bool {
        if Route.ClientKind != ClientKind.Anthropic { return false }
        let prepared = PrepareHistory(request, context.Conversation, context.Reasoning, context.PreparedPrompt)
        let (canonical, _) = BuildCanonicalRequest(prepared, nil, nil, context.Config)
        return AnthropicRequest.EndsWithFinalReply(canonical, WireOptions(context.Reasoning, true, context.AllowInlineSystem, nil))
    }

    internal func SerializeRequest(canonicalRequest JsonElement) []uint8 -> SerializeRequest(canonicalRequest, nil, false)

    internal func SerializeRequest(canonicalRequest JsonElement, verbosity string?, hostedWebSearch bool,
                                   effort CatalogEffort? = nil, summary ReasoningSummary? = nil) []uint8 ->
        ProviderRequestJson.Serialize(ConvertRequest(canonicalRequest, nil, verbosity, hostedWebSearch,
            ProviderReasoningOptions(effort, summary), true),
            modelVisible: true, messagesWire: Route.ClientKind == ClientKind.Anthropic, wireModel: Model.WireModel)

    internal func PrepareAttempt(canonicalRequest JsonElement, extras IEnumerable[FetchHeader]? = nil,
                                 allowedTools IReadOnlySet[string]? = nil,
                                 reasoning ProviderReasoningOptions? = nil,
                                 mode ProviderAttemptMode = ProviderAttemptMode.Generation,
                                 verbosity string? = nil, hostedWebSearch bool = false,
                                 allowInlineSystem bool = true, logicalCallId string? = nil,
                                 observe Action[ModelRequestStep]? = nil, interceptDispatch bool = false,
                                 turnOptions TurnLoopConfig? = nil, interactionType string = "conversation-agent",
                                 dispatchState ModelDispatchState? = nil,
                                 originalInput JsonElement = default(JsonElement), freshConnection bool = false,
                                 refreshedCredential FetchHeader? = nil,
                                 originalMessages ImmutableList[CanonicalMessage]? = nil) ProviderAttempt {
        if replay && !interceptDispatch { throw ProviderHttpConfigurationException("Replay model dispatch is not available.") }
        let _ = RequireClient()
        let stream = mode == ProviderAttemptMode.Generation
        let messages = Route.ClientKind == ClientKind.Anthropic
        let (request, forcedChoice) = BuildCanonicalRequest(canonicalRequest, allowedTools, observe, turnOptions)
        let options = WireOptions(reasoning, stream, allowInlineSystem, nil)
        observe?.Invoke(ModelRequestStep.Headers)
        let defaults = []FetchHeader{FetchHeader("Content-Type", "application/json"),
            FetchHeader("Accept", if stream { "text/event-stream" } else { "application/json" }),
            FetchHeader("User-Agent", userAgent.Format())}
        let requestId = Guid.NewGuid().ToString("N")
        let wireHeaders = List[FetchHeader]()
        if messages {
            wireHeaders.Add(FetchHeader("anthropic-version", "2023-06-01"))
            let betas = AnthropicRequest.ThinkingBetas(request, options)
            if betas.Count != 0 { wireHeaders.Add(FetchHeader("anthropic-beta", string.Join(",", betas))) }
        }
        let target = endpoint.Resolve(provider.ResolveBaseUrl())
        let headers = if replay { Array.Empty[FetchHeader]() } else {
            provider.ResolveHeaders(target, extras ?? Array.Empty[FetchHeader](),
                defaults, wireHeaders.ToArray(), requestId, messages, interactionType)
        }
        observe?.Invoke(ModelRequestStep.Convert)
        let (wire, chatProjection, control) = ConvertBody(request, options, forcedChoice, verbosity, hostedWebSearch, reasoning,
            turnOptions, stream)
        if !stream && (mode != ProviderAttemptMode.MessagesCacheKeepAlive || Route.ClientKind != ClientKind.Anthropic ||
            !wire.TryGetProperty("max_tokens", out let maxTokens) || !ProviderRequestJson.IsZeroNumber(maxTokens)) {
            throw ProviderHttpConfigurationException("Buffered attempts require a Messages cache keep-alive with max_tokens set to zero.")
        }
        let sentEffort = SentEffort(wire, messages)
        let resolvedEffort = reasoning?.Effort ?? Policy.Reasoning.AgentDefault
        let seed = ProjectionField.Member(wire, "seed")
        let metadata = ProviderAttemptMetadata(logicalCallId ?? callId,
            Guid.NewGuid().ToString("N"), requestId, endpoint.Path, "http", interactionType,
            resolvedEffort?.ToString().ToLowerInvariant(), sentEffort, seed.ValueKind == JsonValueKind.Number)
        let inlineSystem = if Route.ClientKind == ClientKind.Anthropic { AnthropicRequest.InlineSystemIndices(wire) } else { Array.Empty[int32]() }
        let body = ProviderRequestJson.Serialize(wire, stream, modelVisible: true,
            messagesWire: Route.ClientKind == ClientKind.Anthropic, wireModel: Model.WireModel)
        let (hasBinaries, images) = if RequestSizeRecovery.Supports(Route.ClientKind) {
            RequestSizeRecovery.BinaryParts(wire)
        } else { (false, 0) }
        return ProviderAttempt(metadata, target, endpoint.Method, headers, body, request, SendAsync, inlineSystem,
            dispatchState, ProjectionField.Member(wire, "tools"), hasBinaries, originalInput, freshConnection, images,
            refreshedCredential, originalMessages, messages && AnthropicRequest.SendsThinkingBinding(wire, headers),
            chatProjection, control)
    }


    // The sampling a generation request would carry, derived from the request body that would be sent.
    internal func EffectiveSampling(reasoning ProviderReasoningOptions?, turnOptions TurnLoopConfig?) JsonObject? {
        let messages = Route.ClientKind == ClientKind.Anthropic
        if !messages && Route.ClientKind != ClientKind.Chat { return nil }
        let effective = reasoning ?? ProviderReasoningOptions()
        let resolved = effective with { EffectiveEffort = ResolveEffort(effective) }
        let probe = JsonElement.Parse("{\"messages\":[{\"role\":\"user\",\"content\":\"x\"}]}")
        let (request, forcedChoice) = BuildCanonicalRequest(probe, nil, nil, turnOptions)
        let options = WireOptions(resolved, true, true, nil)
        let (wire, _, _) = ConvertBody(request, options, forcedChoice, nil, false, resolved, turnOptions, true)
        let result = JsonObject()
        let temperature = ProjectionField.Member(wire, "temperature")
        if temperature.ValueKind == JsonValueKind.Number { result["temperature"] = temperature.GetDouble() }
        if let effort = SentEffort(wire, messages) { result["effort"] = effort }
        let think = ProjectionField.Member(wire, "think")
        let enableThinking = ProjectionField.Member(ProjectionField.Member(wire, "chat_template_kwargs"), "enable_thinking")
        if think.ValueKind == JsonValueKind.False || enableThinking.ValueKind == JsonValueKind.False { result["think"] = false }
        return result
    }

    private func ConvertRequest(canonicalRequest JsonElement, allowedTools IReadOnlySet[string]?,
                                verbosity string?, hostedWebSearch bool, reasoning ProviderReasoningOptions?,
                                generation bool, allowInlineSystem bool = true,
                                betas List[string]? = nil) JsonElement {
        let (request, forcedChoice) = BuildCanonicalRequest(canonicalRequest, allowedTools, nil, nil)
        let options = WireOptions(reasoning, generation, allowInlineSystem, betas)
        let (wire, _, _) = ConvertBody(request, options, forcedChoice, verbosity, hostedWebSearch, reasoning, nil, generation)
        return wire
    }

    private func BuildCanonicalRequest(canonicalRequest JsonElement, allowedTools IReadOnlySet[string]?,
                                       observe Action[ModelRequestStep]?, turnOptions TurnLoopConfig?) (JsonElement, ForcedToolChoice?) {
        observe?.Invoke(ModelRequestStep.BuildTools)
        let tools = RequestToolOptions.Project(canonicalRequest, allowedTools)
        let forcedChoice = if canonicalRequest.ValueKind == JsonValueKind.Object &&
            canonicalRequest.TryGetProperty("tool_choice", out let choice) { RequestToolOptions.ReadForcedChoice(choice) } else { nil }
        if forcedChoice != nil {
            RequestToolOptions.ValidateModel(Model, provider.Configuration.Type)
            RequestToolOptions.ValidateOffers(forcedChoice, tools, Route.ClientKind)
        }
        let filteredTools = if tools == nil { Array.Empty[JsonElement]() }
            else if allowedTools != nil || tools.Count == 0 { tools } else { nil }
        observe?.Invoke(ModelRequestStep.CompletionOptions)
        let request = ChatRequestOptions.Prepare(canonicalRequest, Route.ClientKind == ClientKind.Chat,
            MaxOutputTokens, filteredTools, Model.WireModel, turnOptions)
        return (request, forcedChoice)
    }

    private func ConvertBody(request JsonElement, options ProviderWireOptions, forcedChoice ForcedToolChoice?,
                             verbosity string?, hostedWebSearch bool, reasoning ProviderReasoningOptions?,
                             turnOptions TurnLoopConfig?, stream bool)
        (JsonElement, ChatRequestProjection?, ChatThinkingControl) {
        let chat = Route.ClientKind == ClientKind.Chat
        let projected = if chat && Converter is ChatCompletionsConverter chatConverter { chatConverter.Project(request) }
                        else { nil }
        let wire = projected?.Body ?? Converter.ToWireRequest(request, options)
        let facts = if chat { ChatFacts(reasoning, turnOptions, stream) } else { nil }
        let prepared = if facts != nil { ChatRequestOptions.FinalizeWireBody(wire, Model.BehaviorId, facts) }
                       else { ResponsesRequestOptions.Apply(wire, Route.ClientKind, Policy.Capabilities, verbosity, hostedWebSearch) }
        if forcedChoice != nil { RequestToolOptions.ValidateWireChoice(forcedChoice, prepared, Route.ClientKind) }
        let control = if facts?.Effort == CatalogEffort.None { facts?.ThinkingControl ?? ChatThinkingControl.None }
                      else { ChatThinkingControl.None }
        return (prepared, projected, control)
    }

    private func ChatFacts(reasoning ProviderReasoningOptions?, turnOptions TurnLoopConfig?, stream bool) ChatCompletionFacts {
        let config = provider.Configuration
        let custom = ChatThinkingControlSupport.IsCustomProvider(config.Type, config.BaseUrl,
            config.ServerKind != nil || config.Origin.Class == ProviderOriginClass.Local)
        let suppressBudget = reasoning?.Effort == CatalogEffort.None && !Policy.Reasoning.SupportsEffort
        let budget = if !suppressBudget && Policy.Policy.ClientOptions.TryGetValue("thinkingBudget", out let value) &&
            value.ValueKind == JsonValueKind.Number && value.TryGetInt32(out let parsed) { parsed } else { nil }
        let openAiThinkingMode = Policy.Policy.ClientOptions.TryGetValue("thinkingMode", out let thinkingMode) &&
            thinkingMode.ValueKind == JsonValueKind.True
        let hostedTemperatureOne = !custom && ChatThinkingControlSupport.IsHostedOpenAi(config.Type) &&
            (openAiThinkingMode || ChatRequestOptions.IsOSeries(Model.BehaviorId))
        let server = ThinkingServer
        return ChatCompletionFacts(ResolveEffort(reasoning), budget, turnOptions?.Temperature, turnOptions?.SamplingSeed,
            config.ServerKind, custom, hostedTemperatureOne, ChatThinkingControlSupport.IsOpenRouter(config.Type), Model.WireModel, stream,
            chatThinking.Select(server, config.ServerKind),
            config.ServerKind == "llama-server" && chatThinking.IsRejected(server, ChatThinkingControl.TemplateKwargs))
    }

    shared {
        private func SentEffort(wire JsonElement, messages bool) string? ->
            if messages { ProjectionField.Text(ProjectionField.Member(wire, "output_config"), "effort") }
            else { ProjectionField.Text(wire, "reasoning_effort") ??
                ProjectionField.Text(ProjectionField.Member(wire, "reasoning"), "effort") }

    }

    private func WireOptions(requested ProviderReasoningOptions?, generation bool,
                             allowInlineSystem bool, betas List[string]?) ProviderWireOptions {
        let reasoning = Policy.Reasoning
        let resolved = if generation { ResolveEffort(requested) } else { nil }
        let anthropic = Route.ClientKind == ClientKind.Anthropic
        let capabilities = if anthropic && !allowInlineSystem {
            Policy.Capabilities with { MidConversationSystemMessages = false }
        } else { Policy.Capabilities }
        return ProviderWireOptions(if anthropic && !generation { nil } else { MaxOutputTokens }, anthropicBudget, capabilities,
            if !anthropic && resolved == CatalogEffort.None { nil } else { resolved }, reasoning.ResolveSummary(requested?.Summary),
            if anthropic { reasoning.Anthropic } else { nil }, Route.ToolResultDocumentTypes,
            AnthropicCacheControl: if anthropic { true } else { nil },
            AnthropicGeneration: generation, AnthropicThinkingDisabled: requested?.DisableThinking == true,
            AnthropicBindingRejected: anthropic && rejectedThinkingBindings.ContainsKey((provider.Key, Model.WireModel)),
            AnthropicBetas: betas, AnthropicEffortRequested: anthropic && requested?.Effort != nil && resolved != nil)
    }

    internal async func TryRefreshCredentialAsync(url Uri, response ProviderHttpResponse,
                                                  token CancellationToken) Task[bool] {
        if credentialRefreshAttempted || response.RejectedCommandCredential == nil { return false }
        credentialRefreshAttempted = true
        let pending = RequireClient().RefreshCredentialAsync(provider.Configuration, url, response, token)
        refreshedCredential = await pending.ConfigureAwait(false)
        return refreshedCredential != nil
    }

    private func SendAsync(url Uri, method HttpMethod, headers []FetchHeader, body []uint8,
                           token CancellationToken, registration FetchCancellation.Registration?,
                           dispatchState ModelDispatchState?, freshConnection bool, credential FetchHeader?) Task[ProviderHttpResponse] ->
        RequireClient().OpenRegisteredAsync(provider.Configuration, url, method, headers, body.AsMemory(), token,
            registration, dispatchState, freshConnection, credential)

    internal func ResolveEffort(options ProviderReasoningOptions?) CatalogEffort? ->
        options?.EffectiveEffort ?? Policy.Reasoning.ResolveEffort(options?.Effort)

    private func RequireClient() ProviderHttpClient -> Client ?? throw ObjectDisposedException("ProviderTurn")

    public func Dispose() {
        let _ = Interlocked.Exchange(ref turnClient, nil)
        Interlocked.Exchange(ref refreshedCredential, nil)?.Dispose()
    }
}
