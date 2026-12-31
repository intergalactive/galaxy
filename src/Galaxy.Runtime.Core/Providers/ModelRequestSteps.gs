package Galaxy.Runtime.Core.Providers

import Galaxy.Runtime.Core
import System
import System.Collections.Immutable
import System.Text.Json
import System.Threading
import System.Threading.Tasks

internal enum ModelRequestStep {
    ResolveModel, PlanRoute, PrepareHistory, BuildTools, CompletionOptions, Headers, Convert,
    Dispatch, ReduceAndNormalize, PostProcess
}

internal data class ModelRequestHooks(
    Observe Action[ModelRequestStep]? = nil,
    Guard Action[JsonElement, int32]? = nil,
    Dispatch Func[TurnAttemptContext, ProviderAttempt, CancellationToken, Task[ProviderHttpResponse]]? = nil,
    ObserveStage Action[string]? = nil,
    ResizeImage Func[ImagePart, ImagePart?]? = nil,
    MeasureRequestBytes Func[ProviderAttempt, int32]? = nil,
    RequestLimitBytes int32? = nil,
    FinalCut Func[ImmutableList[CanonicalMessage], ImmutableList[CanonicalMessage]?]? = nil,
    ObserveFinalizedMessages Action[ImmutableList[CanonicalMessage]]? = nil,
    ObserveBuildMessages Action[ImmutableList[CanonicalMessage]]? = nil)

internal data class ModelCallOrigin(SessionId string, AgentId string?, InteractionId string?, AgentTaskId string? = nil)

internal sealed class ModelConnectionPolicy {
    internal var ChatReuseDisabled bool
}

internal sealed class ModelDispatchState(main CancellationToken, interrupt CancellationToken) {
    internal var PreparingToDispatch bool
    internal var OutputObserved bool
    internal var ResponseOrigin string?
    internal var CompletedApiFailure AttemptOutcome.ApiError?
    // Entering SendAsync can still leave an attempt waiting for DNS, TLS, or a write.
    internal let Written RequestWriteMarker = RequestWriteMarker()

    // The transport token is notified asynchronously; check the sources before opening HTTP.
    internal prop Source TurnCancellationSource ->
        if main.IsCancellationRequested { TurnCancellationSource.Main }
        else if interrupt.IsCancellationRequested { TurnCancellationSource.Interrupt }
        else { TurnCancellationSource.None }

    internal func Check(token CancellationToken) {
        main.ThrowIfCancellationRequested()
        interrupt.ThrowIfCancellationRequested()
        token.ThrowIfCancellationRequested()
    }

    internal func BeginDispatch(token CancellationToken) {
        Check(token)
        PreparingToDispatch = false
    }
}

// Scoped to one turn, including its retries. The underlying engine owns the HTTP pool.
internal sealed class ModelTurnScope : IDisposable {
    private var turn ProviderTurn?
    internal var InputTokenEstimate int64?
    internal prop AcceptsPdfToolResults bool -> turn?.Route.ToolResultDocumentTypes.Contains(ViewPdf.MimeType) ?? false

    internal func Get(context TurnAttemptContext, create Func[TurnAttemptContext, ProviderTurn]) ProviderTurn {
        if let existing = turn { return existing }
        let created = create(context)
        turn = created
        return created
    }

    public func Dispose() {
        turn?.Dispose()
        turn = nil
    }
}
