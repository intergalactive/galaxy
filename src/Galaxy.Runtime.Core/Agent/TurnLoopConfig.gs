package Galaxy.Runtime.Core

import Galaxy.Base.Configuration
import Galaxy.Runtime.Core.Providers
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Text.Json

internal data class RateLimitRetryPolicy(DefaultRetryAfterSeconds float64, InitialRetryAfterBackoffExtraSeconds float64,
                                         RetryAfterBackoffExtraGrowth float64, MaxRetryAfterSeconds float64)

internal data class TurnLoopConfig(
    ErrorCodesToRetry ImmutableArray[RetryStatusRange], Streaming bool, AllowMultipleToolCalls bool,
    RateLimitRetryPolicy RateLimitRetryPolicy, TerminalToolNames ImmutableHashSet[string],
    InitialTurnCount uint32? = nil, MaxSlowStreamRetries uint32? = nil, ResponseFormat JsonElement? = nil,
    Model string? = nil, ModelInfoJson string? = nil, MaxRetries uint32 = 5U,
    MaxLengthContinuations uint32 = 2U, MaxReasoningOnlyContinuations uint32 = 2U, MaxEmptyResponseRetries uint32 = 3U,
    RequestHeaders ImmutableDictionary[string, string]? = nil, Temperature float64? = nil, SamplingSeed int64? = nil) {
    internal prop FirstTurn uint64 -> if InitialTurnCount == nil { 0UL } else { uint64(InitialTurnCount.Value) + 1UL }

    internal func AllowsExtraStatus(status int32) bool {
        for statuses in ErrorCodesToRetry {
            if statuses.Contains(status) { return true }
        }
        return false
    }

    shared {
        private func RatePolicy(wireApi string?) RateLimitRetryPolicy ->
            RateLimitRetryPolicy(5.0, 1.0, 2.0, if wireApi == ClientKind.Responses { 60.0 } else { 180.0 })

        internal func ForTurn(config TurnLoopConfig, model string, modelInfoJson string, wireApi string,
                              terminalTools IEnumerable[string], responseFormat JsonElement? = nil,
                              initialTurnCount uint32? = nil, maxSlowStreamRetries uint32? = nil) TurnLoopConfig ->
            config with { Model = model, ModelInfoJson = modelInfoJson, RateLimitRetryPolicy = RatePolicy(wireApi),
                ResponseFormat = responseFormat?.Clone(), InitialTurnCount = initialTurnCount,
                MaxSlowStreamRetries = maxSlowStreamRetries,
                TerminalToolNames = ImmutableHashSet.CreateRange(StringComparer.Ordinal, terminalTools) }

        internal func Resolve(settings SettingsSnapshot, sessionOptions JsonElement?, wireApi string?,
                              validatedRetryCodes ImmutableArray[RetryStatusRange]? = nil) TurnLoopConfig {
            if sessionOptions != nil && sessionOptions.Value.ValueKind != JsonValueKind.Object {
                throw InvalidOption("Session options must be an object.")
            }
            let ranges = validatedRetryCodes ?? ReadRetryCodes(sessionOptions) ??
                ParseRetryCodes(Member(Member(Member(settings.Get("service"), "agent"), "retryPolicy"), RetryStatusRange.OptionName)) ??
                ImmutableArray[RetryStatusRange].Empty
            return TurnLoopConfig(ranges, ReadBoolean(sessionOptions, "streaming", false),
                ReadBoolean(sessionOptions, "allowMultipleToolCalls", true), RatePolicy(wireApi),
                TerminalToolNames: ImmutableHashSet[string].Empty,
                Temperature: ReadTemperature(Member(Member(settings.Get("service"), "agent"), "temperature")),
                SamplingSeed: ReadSamplingSeed(sessionOptions))
        }

        private func ReadTemperature(value JsonElement?) float64? ->
            if value?.ValueKind == JsonValueKind.Number && value.Value.TryGetDouble(out let number) &&
                float64.IsFinite(number) { number } else { nil }

        internal func ReadSamplingSeed(sessionOptions JsonElement?) int64? {
            let value = Member(sessionOptions, "samplingSeed")
            if value == nil { return nil }
            if value.Value.ValueKind != JsonValueKind.Number || !value.Value.TryGetInt64(out let seed) ||
                seed < 0L || seed > int64(int32.MaxValue) {
                throw InvalidOption("samplingSeed must be an integer from 0 to 2147483647.")
            }
            return seed
        }

        internal func ReadRetryCodes(sessionOptions JsonElement?) ImmutableArray[RetryStatusRange]? ->
            ParseRetryCodes(Member(sessionOptions, RetryStatusRange.OptionName))

        private func ParseRetryCodes(codes JsonElement?) ImmutableArray[RetryStatusRange]? {
            if codes == nil { return nil }
            let (parsed, error) = RetryStatusRange.Parse(codes.Value)
            if error != nil { throw InvalidOption(error) }
            return parsed
        }

        private func ReadBoolean(options JsonElement?, name string, fallback bool) bool {
            let value = Member(options, name)
            if value == nil { return fallback }
            if value.Value.ValueKind is not (JsonValueKind.True or JsonValueKind.False) {
                throw InvalidOption("$name must be a boolean.")
            }
            return value.Value.GetBoolean()
        }

        private func InvalidOption(message string) StructuredRequestException ->
            StructuredRequestException(RequestErrorEnvelope(RequestErrorCode.InvalidParams, message, nil))

        private func Member(value JsonElement?, name string) JsonElement? ->
            if value?.ValueKind == JsonValueKind.Object && value.Value.TryGetProperty(name, out let field) { field } else { nil }
    }
}

internal data struct TurnRetryBudget(Retries uint32 = 0U, RecoveryCreditUsed bool = false) {
    internal func TryApiRetry(config TurnLoopConfig, delaySeconds float64, outcome AttemptOutcome.ApiError) TurnRetryBudget? ->
        TryRetry(config, delaySeconds, outcome.CredentialRefreshed || outcome.RequestChangedByProcessor)

    internal func TryRetry(config TurnLoopConfig, delaySeconds float64, processorRecovery bool) TurnRetryBudget? {
        if !(delaySeconds >= 0.0 && delaySeconds <= config.RateLimitRetryPolicy.MaxRetryAfterSeconds) { return nil }
        if Retries < config.MaxRetries { return TurnRetryBudget(Retries + 1U, RecoveryCreditUsed) }
        if Retries == config.MaxRetries && processorRecovery && !RecoveryCreditUsed {
            return TurnRetryBudget(Retries + 1U, true)
        }
        return nil
    }
}
