package Galaxy.Runtime.Core.Providers

import Galaxy.Runtime.Core
import Galaxy.Runtime.Core.Events
import Galaxy.Base.Tokens
import System
import System.Collections.Generic
import System.Net.Http
import System.Text.Json
import System.Threading
import System.Threading.Tasks

internal data class ProviderAttemptMetadata(CallId string, CorrelationId string, RequestId string,
                                           ApiEndpoint string, Transport string)

internal enum ProviderAttemptMode { Generation, MessagesCacheKeepAlive }

internal sealed class ProviderAttempt(metadata ProviderAttemptMetadata, url Uri, method HttpMethod,
                                      headers []FetchHeader, body []uint8,
                                      send Func[Uri, HttpMethod, []FetchHeader, []uint8, CancellationToken,
                                                FetchCancellation.Registration?, RequestWriteMarker?,
                                                Task[ProviderHttpResponse]], inlineSystemIndices ([]int32)? = nil) {
    internal let Metadata ProviderAttemptMetadata = metadata
    internal let Url Uri = url
    internal let Method HttpMethod = method
    internal let InlineSystemIndices ([]int32)? = inlineSystemIndices
    private var opened int32

    internal func OpenAsync(token CancellationToken, registration FetchCancellation.Registration? = nil,
                            dispatch RequestWriteMarker? = nil) Task[ProviderHttpResponse] {
        if Interlocked.Exchange(ref opened, 1) != 0 { throw InvalidOperationException("The provider attempt has already started.") }
        return send(Url, Method, headers, body, token, registration, dispatch)
    }
}

internal sealed class ProviderTurn(route ProviderRoute, model ModelIdentity, maxOutputTokens float64?,
                                   converter IProviderConverter, client ProviderHttpClient, provider ProviderInstance,
                                   endpoint DispatchEndpoint, userAgent ProviderUserAgent, policy ResolvedModelPolicy,
                                   estimator ModelTokenEstimator, replay bool, historyOptions HistoryPreparationOptions) : IDisposable {
    internal let Route ProviderRoute = route
    internal let Model ModelIdentity = model
    internal let MaxOutputTokens float64? = maxOutputTokens
    internal let Converter IProviderConverter = converter
    internal let Policy ResolvedModelPolicy = policy
    internal let HistoryOptions HistoryPreparationOptions = historyOptions
    internal prop Origin ProviderOrigin -> provider.Configuration.Origin
    private let callId string = Guid.NewGuid().ToString("N")
    private var turnClient ProviderHttpClient? = client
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

    private prop AnthropicThinkingBudget int32? ->
        if Route.ClientKind == ClientKind.Anthropic && Policy.Policy.ClientOptions.TryGetValue("thinkingBudget", out let budget) {
            budget.GetInt32()
        } else { nil }

    internal func PrepareHistory(request JsonElement, conversation SessionEventCore.RunConversation?) JsonElement {
        if Route.ClientKind == ClientKind.Anthropic && Policy.Reasoning.ResolveEffort(nil) != CatalogEffort.None {
            AnthropicRequest.ValidateExplicitHistory(request, Route.ToolResultDocumentTypes)
        }
        return HistoryPreparation.PrepareRequest(request, conversation, HistoryOptions)
    }

    internal func SerializeRequest(canonicalRequest JsonElement) []uint8 -> SerializeRequest(canonicalRequest, nil, false)

    internal func SerializeRequest(canonicalRequest JsonElement, verbosity string?, hostedWebSearch bool,
                                   effort CatalogEffort? = nil, summary ReasoningSummary? = nil) []uint8 ->
        ProviderRequestJson.Serialize(ConvertRequest(canonicalRequest, nil, verbosity, hostedWebSearch, effort, summary, true),
            modelVisible: true, messagesWire: Route.ClientKind == ClientKind.Anthropic, wireModel: Model.WireModel)

    internal func PrepareAttempt(canonicalRequest JsonElement, extras IEnumerable[FetchHeader]? = nil,
                                 allowedTools IReadOnlySet[string]? = nil,
                                 messagesBetas IReadOnlyList[string]? = nil,
                                 mode ProviderAttemptMode = ProviderAttemptMode.Generation,
                                 verbosity string? = nil, hostedWebSearch bool = false,
                                 allowInlineSystem bool = true, logicalCallId string? = nil) ProviderAttempt ->
        PrepareAttempt(canonicalRequest, extras, allowedTools, messagesBetas, mode, verbosity, hostedWebSearch, nil, nil,
            allowInlineSystem, logicalCallId)

    internal func PrepareAttempt(canonicalRequest JsonElement, extras IEnumerable[FetchHeader]?,
                                 allowedTools IReadOnlySet[string]?, messagesBetas IReadOnlyList[string]?,
                                 mode ProviderAttemptMode, verbosity string?, hostedWebSearch bool,
                                 effort CatalogEffort?, summary ReasoningSummary?, allowInlineSystem bool = true,
                                 logicalCallId string? = nil) ProviderAttempt {
        if replay { throw ProviderHttpConfigurationException("Replay model dispatch is not available.") }
        let _ = RequireClient()
        let stream = mode == ProviderAttemptMode.Generation
        let wire = ConvertRequest(canonicalRequest, allowedTools, verbosity, hostedWebSearch, effort, summary, stream, allowInlineSystem)
        if !stream && (mode != ProviderAttemptMode.MessagesCacheKeepAlive || Route.ClientKind != ClientKind.Anthropic ||
            !wire.TryGetProperty("max_tokens", out let maxTokens) || !ProviderRequestJson.IsZeroNumber(maxTokens)) {
            throw ProviderHttpConfigurationException("Buffered attempts require a Messages cache keep-alive with max_tokens set to zero.")
        }
        let defaults = []FetchHeader{FetchHeader("Content-Type", "application/json"),
            FetchHeader("Accept", if stream { "text/event-stream" } else { "application/json" }),
            FetchHeader("User-Agent", userAgent.Format())}
        let requestId = Guid.NewGuid().ToString("N")
        let wireHeaders = List[FetchHeader]()
        if Route.ClientKind == ClientKind.Anthropic {
            wireHeaders.Add(FetchHeader("anthropic-version", "2023-06-01"))
            if messagesBetas != nil && messagesBetas.Count != 0 {
                wireHeaders.Add(FetchHeader("anthropic-beta", string.Join(",", messagesBetas)))
            }
        }
        let target = endpoint.Resolve(provider.ResolveBaseUrl())
        let headers = provider.ResolveHeaders(target, extras ?? Array.Empty[FetchHeader](),
            defaults, wireHeaders.ToArray(), requestId)
        let metadata = ProviderAttemptMetadata(logicalCallId ?? callId, Guid.NewGuid().ToString("N"), requestId, endpoint.Path, "http")
        let inlineSystem = if Route.ClientKind == ClientKind.Anthropic { AnthropicRequest.InlineSystemIndices(wire) } else { Array.Empty[int32]() }
        let body = ProviderRequestJson.Serialize(wire, stream, modelVisible: true,
            messagesWire: Route.ClientKind == ClientKind.Anthropic, wireModel: Model.WireModel)
        return ProviderAttempt(metadata, target, endpoint.Method, headers, body, SendAsync, inlineSystem)
    }

    private func ConvertRequest(canonicalRequest JsonElement, allowedTools IReadOnlySet[string]?,
                                verbosity string?, hostedWebSearch bool, effort CatalogEffort?,
                                summary ReasoningSummary?, generation bool, allowInlineSystem bool = true) JsonElement {
        let chat = Route.ClientKind == ClientKind.Chat
        let tools = RequestToolOptions.Project(canonicalRequest, allowedTools)
        let forcedChoice = if canonicalRequest.ValueKind == JsonValueKind.Object &&
            canonicalRequest.TryGetProperty("tool_choice", out let choice) { RequestToolOptions.ReadForcedChoice(choice) } else { nil }
        if forcedChoice != nil {
            RequestToolOptions.ValidateModel(Model, provider.Configuration.Type)
            RequestToolOptions.ValidateOffers(forcedChoice, tools, Route.ClientKind)
        }
        let filteredTools = if allowedTools != nil { tools } else { nil }
        let request = ChatRequestOptions.Prepare(canonicalRequest, chat, MaxOutputTokens, filteredTools)
        let reasoning = Policy.Reasoning
        let resolved = if generation { reasoning.ResolveEffort(effort) } else { nil }
        let disablesThinking = resolved == CatalogEffort.None
        let anthropic = Route.ClientKind == ClientKind.Anthropic
        let capabilities = if anthropic && !allowInlineSystem {
            Policy.Capabilities with { MidConversationSystemMessages = false }
        } else { Policy.Capabilities }
        let outputLimit = if anthropic && !generation { nil } else { MaxOutputTokens }
        let wire = Converter.ToWireRequest(request, ProviderWireOptions(outputLimit,
            if disablesThinking && anthropic { nil } else { AnthropicThinkingBudget }, capabilities,
            if disablesThinking { nil } else { resolved }, reasoning.ResolveSummary(summary),
            if anthropic { reasoning.Anthropic } else { nil }, Route.ToolResultDocumentTypes,
            AnthropicCacheControl: if anthropic { true } else { nil },
            AnthropicThinkingDisabled: anthropic && disablesThinking))
        let prepared = if chat {
                           ChatRequestOptions.FinalizeWireBody(wire, Model.BehaviorId, disablesThinking, provider.Configuration.ServerKind)
                       } else if anthropic && disablesThinking {
                           ReasoningRequestOptions.DisableAnthropicThinking(wire)
                       } else { ResponsesRequestOptions.Apply(wire, Route.ClientKind, Policy.Capabilities, verbosity, hostedWebSearch) }
        if forcedChoice != nil { RequestToolOptions.ValidateWireChoice(forcedChoice, prepared, Route.ClientKind) }
        return prepared
    }

    private func SendAsync(url Uri, method HttpMethod, headers []FetchHeader, body []uint8,
                           token CancellationToken, registration FetchCancellation.Registration?,
                           dispatch RequestWriteMarker?) Task[ProviderHttpResponse] ->
        RequireClient().OpenRegisteredAsync(provider.Configuration, url, method, headers, body.AsMemory(), token, registration, dispatch)

    private func RequireClient() ProviderHttpClient -> Client ?? throw ObjectDisposedException("ProviderTurn")

    public func Dispose() { let _ = Interlocked.Exchange(ref turnClient, nil) }
}
