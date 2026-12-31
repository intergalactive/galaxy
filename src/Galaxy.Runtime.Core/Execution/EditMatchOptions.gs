package Galaxy.Runtime.Core

import Galaxy.Runtime.Core.Providers
import System.Text.Json

internal data class EditMatchOptions(MaxFuzzyLevel int32 = 10, MissFeedback bool = false, ResultFeedback bool = false) {
    shared {
        internal func Resolve(sessionOptions JsonElement, policy ModelPolicy?, flags FeatureFlagSnapshot?) EditMatchOptions {
            let session = if sessionOptions.ValueKind == JsonValueKind.Object &&
                sessionOptions.TryGetProperty("edit", out let edit) && edit.ValueKind == JsonValueKind.Object {
                edit
            } else { default(JsonElement) }
            let overrides = policy?.ToolConfigOverrides
            let ceiling = if session.ValueKind == JsonValueKind.Object &&
                session.TryGetProperty("maxFuzzyLevel", out let max) { MaxLevel(max) } else { nil }
            let feedback = if session.ValueKind == JsonValueKind.Object &&
                session.TryGetProperty("missFeedback", out let miss) { BooleanValue(miss) } else { nil }
            let policyCeiling = if overrides != nil &&
                overrides.TryGetValue("maxFuzzyLevel", out let policyMax) { MaxLevel(policyMax) } else { nil }
            let policyFeedback = if overrides != nil &&
                overrides.TryGetValue("editMissFeedback", out let policyMiss) { BooleanValue(policyMiss) } else { nil }
            let resultFeedback = flags?.IsEnabled("EDIT_RESULT_FEEDBACK") ?? false
            return EditMatchOptions(ceiling ?? policyCeiling ?? 10,
                feedback ?? policyFeedback ?? resultFeedback, resultFeedback)
        }

        private func MaxLevel(value JsonElement) int32? ->
            if value.ValueKind == JsonValueKind.Number &&
                value.TryGetInt32(out let level) && level >= 0 && level <= 10 { level } else { nil }

        private func BooleanValue(value JsonElement) bool? ->
            if value.ValueKind is JsonValueKind.True or JsonValueKind.False { value.GetBoolean() } else { nil }
    }
}
