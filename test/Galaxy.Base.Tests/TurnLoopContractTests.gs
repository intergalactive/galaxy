package Galaxy.Base.Tests

import Galaxy.Base.Configuration
import Galaxy.Runtime
import Galaxy.Runtime.Core
import System
import System.Reflection
import System.Text.Json
import System.Threading
import Xunit

public class TurnLoopContractTests {
    private let process ProcessScope = ProcessScope(FeatureRegistrationCatalog.CreateRegistry())

    @Theory
    @InlineData(nil, true, true, true, false)
    @InlineData("[]", false, false, false, false)
    @InlineData("[418.0]", true, false, false, false)
    @InlineData("[[5e2,599]]", false, true, true, false)
    @InlineData("[425, [500]]", false, true, true, true)
    public func SessionOptionReplacesRetrySetting(option string?, teapot bool, serverStart bool, serverEnd bool, tooEarly bool) {
        using let engine = process.OpenEngine(LaunchConfiguration())
        let settings = JsonElement.Parse("{\"service\":{\"agent\":{\"retryPolicy\":{\"errorCodesToRetry\":[418,[500,599]]}}}}")
        let options JsonElement? = if option == nil { nil } else { JsonElement.Parse("{\"errorCodesToRetry\":$option}") }
        using let session = engine.OpenSession(CancellationToken.None, settingsOptions: settings, sessionOptions: options)
        let config = session.TurnLoop
        Assert.Equal(teapot, config.AllowsExtraStatus(418))
        Assert.Equal(serverStart, config.AllowsExtraStatus(500))
        Assert.Equal(serverEnd, config.AllowsExtraStatus(599))
        Assert.Equal(tooEarly, config.AllowsExtraStatus(425))
        Assert.False(config.AllowsExtraStatus(499))
        Assert.False(config.AllowsExtraStatus(600))
    }

    @Theory
    @InlineData("[418,\"500\"]", "errorCodesToRetry[1]")
    @InlineData("[418,[599,500]]", "errorCodesToRetry[1]")
    @InlineData("[[500,null]]", "errorCodesToRetry[0]")
    @InlineData("[418.00000000000001]", "errorCodesToRetry[0]")
    @InlineData("[418.00000000000000000000000000001]", "errorCodesToRetry[0]")
    @InlineData("[[599.00000000000001]]", "errorCodesToRetry[0]")
    @InlineData("null", "errorCodesToRetry")
    public func InvalidOptionsReportInvalidParamsAndDoNotPublish(option string, expected string) {
        using let engine = process.OpenEngine(LaunchConfiguration())
        let options = JsonElement.Parse("{\"errorCodesToRetry\":$option}")
        let id = "turn-loop-validation"
        let error = Assert.Throws[StructuredRequestException](() -> {
            using let _ = engine.OpenSession(CancellationToken.None, publicId: id, sessionOptions: options)
        })
        Assert.Equal(RequestErrorCode.InvalidParams, error.Error.Code)
        Assert.Contains(expected, error.Error.Message)
        using let accepted = engine.OpenSession(CancellationToken.None, publicId: id)
        Assert.Empty(accepted.TurnLoop.ErrorCodesToRetry)
    }

    @Theory
    @InlineData("[418,[500,600]]")
    @InlineData("[418,[599,500]]")
    public func InvalidSettingsReportTheKeyInsteadOfPartiallyApplyingIt(statuses string) {
        using let engine = process.OpenEngine(LaunchConfiguration())
        using let session = engine.OpenSession(CancellationToken.None, settingsOptions:
            JsonElement.Parse("{\"service\":{\"agent\":{\"retryPolicy\":{\"errorCodesToRetry\":$statuses}}}}"))
        Assert.Empty(session.TurnLoop.ErrorCodesToRetry)
        Assert.Contains(session.Settings.Problems, problem ->
            problem.Code == ConfigurationProblemCodes.InvalidValue && problem.Key == RetryStatusRange.SettingPath)
    }

    @Theory
    @InlineData("chat", 180.0)
    @InlineData("responses", 60.0)
    public func KnobDefaultsAndRecoveryCredit(wireApi string, maximum float64) {
        using let engine = process.OpenEngine(LaunchConfiguration())
        using let session = engine.OpenSession(CancellationToken.None, isExperimentalMode: true)
        let config = TurnLoopConfig.ForTurn(session.TurnLoop, "model", "{}", wireApi, []string{"done"}, nil, nil, nil)
        Assert.Equal(RateLimitRetryPolicy(5.0, 1.0, 2.0, maximum), config.RateLimitRetryPolicy)
        Assert.Equal(5U, config.MaxRetries)
        Assert.Equal(2U, config.MaxLengthContinuations)
        Assert.Equal(2U, config.MaxReasoningOnlyContinuations)
        Assert.Equal(3U, config.MaxEmptyResponseRetries)
        Assert.Equal(0UL, config.FirstTurn)
        Assert.Null(config.MaxSlowStreamRetries)
        Assert.Null(config.ResponseFormat)
        Assert.True(config.AllowMultipleToolCalls)
        Assert.False(config.Streaming)
        Assert.True(config.TerminalToolNames.Contains("done"))
        Assert.False(config.TerminalToolNames.Contains("Done"))
        Assert.Empty(config.ErrorCodesToRetry)
        let flags = session.FeatureFlags.Snapshot()
        for name in []string{"STREAM_INTERRUPTION_RECOVERY", "REASONING_EXHAUSTION_RECOVERY"} {
            Assert.NotNull(FeatureFlagCatalog.Find(name))
            Assert.False(flags.IsEnabled(name))
        }

        var budget = TurnRetryBudget()
        for i in 0 ... 5 {
            budget = budget.TryRetry(config, 0.0, true).Value
            Assert.Equal(uint32(i + 1), budget.Retries)
            Assert.False(budget.RecoveryCreditUsed)
        }
        Assert.Null(budget.TryRetry(config, 0.0, false))
        Assert.Null(budget.TryRetry(config, maximum + 0.01, true))
        for refreshed in []bool{false, true} {
            let recovery = AttemptOutcome.ApiError("error", JsonElement.Parse("{}"), nil, nil, refreshed, !refreshed, false, nil, "retry")
            let credited TurnRetryBudget = budget.TryApiRetry(config, maximum, recovery).Value
            Assert.True(credited.RecoveryCreditUsed)
            Assert.Equal(6U, credited.Retries)
            Assert.Null(credited.TryApiRetry(config, 0.0, recovery))
        }
    }

    @Fact
    public func FailureKindsKeepTheirExactAttemptOutcome() {
        let api = AttemptOutcome.ApiError("error", JsonElement.Parse("{}"), 0.0, "authentication", true, false, false, "id", "unavailable")
        let abort = AttemptOutcome.UserAbort(nil, nil)
        let nonApi = AttemptOutcome.NonApiRetry("error", 1.0, "stream", "connection dropped")
        let terminal = AttemptOutcome.NonRetryableError(nil, "invalid config")
        let elapsed = TimeSpan.FromSeconds(2)
        let rows = [](FailedRun, AttemptOutcome, Type){
            (AttemptResults.Failure(abort)!!, abort, typeof(FailedRun.AbortedRun)),
            (AttemptResults.Failure(api)!!, api, typeof(FailedRun.RawApiFailure)),
            (AttemptResults.Exhaust(api, 5U, elapsed), api, typeof(FailedRun.RetriesExhausted)),
            (AttemptResults.Exhaust(nonApi, 5U, elapsed), nonApi, typeof(FailedRun.RetriesExhausted)),
            (AttemptResults.Failure(terminal)!!, terminal, typeof(FailedRun.InternalRunError))
        }
        for (failure, outcome, expected) in rows {
            Assert.Equal(expected, failure.GetType())
            Assert.Same(outcome, failure.LastAttempt)
        }
        let spent = Assert.IsType[FailedRun.RetriesExhausted](rows[2].Item1)
        Assert.Equal("id", spent.LastRequestId)
        Assert.Equal("unavailable", spent.LastMessage)
        Assert.True(api.CredentialRefreshed)
        Assert.False(api.RequestChangedByProcessor)
        Assert.Null(Assert.IsType[FailedRun.RetriesExhausted](rows[3].Item1).LastApiError)
        let closed = typeof(AttemptOutcome)
        Assert.All(closed.GetConstructors(BindingFlags.Instance | BindingFlags.Public | BindingFlags.NonPublic),
            ctor -> Assert.True(ctor.IsPrivate))
        Assert.All(closed.GetNestedTypes(BindingFlags.Public | BindingFlags.NonPublic),
            outcome -> Assert.True(outcome.IsSealed))
    }

    @Fact
    public func ContinuationStateSurvivesATurnBoundary() {
        let pending = ContinuationState(2U, 1U, PendingContinuation(ContinuationSource.ReasoningExhaustion, 3U),
            2U, false, "partial reply", PendingStreamRecovery("interrupted", 3U))
        let next = pending.ForNextTurn(true)
        Assert.True(next.RetryBudgetRemaining)
        Assert.Equal(pending, next.ForNextTurn(false))
    }
}
