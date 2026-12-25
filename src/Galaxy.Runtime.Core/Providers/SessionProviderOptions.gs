package Galaxy.Runtime.Core.Providers

import Galaxy.Base.Protocol
import Galaxy.Base.Strings
import Galaxy.Contracts
import Galaxy.Runtime.Core
import System
import System.Text.Json

internal data class SessionProviderOptions(Config ProviderConfig, Model string) {
    shared {
        internal func Read(options JsonElement?) SessionProviderOptions? {
            if options == nil { return nil }
            if options.Value.ValueKind != JsonValueKind.Object {
                throw Invalid("Session options must be an object.")
            }
            let args = options.Value
            for field in []string{"providers", "models"} {
                if args.TryGetProperty(field, out _) { throw Invalid("Unknown session parameter \"$field\".") }
            }
            if !args.TryGetProperty("provider", out let provider) { return nil }
            let selection = ReadRequiredModel(args, provider)
            try {
                return SessionProviderOptions(ProviderConfiguration.Decode(provider), selection)
            } catch (error ProviderHttpConfigurationException) {
                throw Invalid(error.Message)
            }
        }

        internal func RequireExplicitModel(options JsonElement) {
            if options.TryGetProperty("provider", out let provider) {
                let _ = ReadRequiredModel(options, provider)
            }
        }

        private func ReadRequiredModel(options JsonElement, provider JsonElement) string {
            if provider.ValueKind != JsonValueKind.Object { throw Invalid("provider must be an object.") }
            if !options.TryGetProperty("model", out let model) || model.ValueKind == JsonValueKind.Null {
                throw Invalid(InterfaceStrings.Format("SX-017"))
            }
            if model.ValueKind != JsonValueKind.String { throw Invalid("model must be a string.") }
            var selection string
            try { selection = model.GetString()!! }
            catch (InvalidOperationException) { throw Invalid("model must be a valid string.") }
            if string.IsNullOrWhiteSpace(selection) { throw Invalid(InterfaceStrings.Format("SX-017")) }
            return selection
        }

        internal func Invalid(message string) StructuredRequestException ->
            StructuredRequestException(RequestErrorEnvelope(RequestErrorCode.InvalidParams, message, nil))

        internal func RequireTopLevelModel(model string?, plan ProviderConfiguration?, catalog ModelCatalog) {
            if model == nil { return }
            if plan?.IsSubagentOnlySelection(model, catalog) ?? catalog.IsSubagentOnly(model, model, nil) {
                throw Invalid("model is only available to subagents.")
            }
        }

        internal func ExplicitModel(options JsonElement?) string? {
            if options != nil && options.Value.TryGetProperty("model", out let model) && model.ValueKind == JsonValueKind.String {
                try { return model.GetString() }
                catch (InvalidOperationException) { return nil }
            }
            return nil
        }
    }
}
