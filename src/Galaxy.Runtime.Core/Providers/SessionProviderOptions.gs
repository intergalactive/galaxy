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
            if provider.ValueKind != JsonValueKind.Object { throw Invalid("provider must be an object.") }
            if !args.TryGetProperty("model", out let model) || model.ValueKind == JsonValueKind.Null {
                throw Invalid(InterfaceStrings.Format("SX-017"))
            }
            if model.ValueKind != JsonValueKind.String { throw Invalid("model must be a string.") }
            var selection string
            try { selection = model.GetString()!! }
            catch (InvalidOperationException) { throw Invalid("model must be a valid string.") }
            if string.IsNullOrWhiteSpace(selection) { throw Invalid(InterfaceStrings.Format("SX-017")) }
            try {
                return SessionProviderOptions(ProviderConfiguration.Decode(provider), selection)
            } catch (error ProviderHttpConfigurationException) {
                throw Invalid(error.Message)
            }
        }

        internal func Invalid(message string) StructuredRequestException ->
            StructuredRequestException(RequestErrorEnvelope(RequestErrorCode.InvalidParams, message, nil))

        internal func RequireTopLevelModel(options JsonElement?, provider SessionProviderOptions?,
                                           plan ProviderConfiguration?, catalog ModelCatalog) {
            let model = provider?.Model ?? ExplicitModel(options)
            if model == nil { return }
            let type = plan?.Type
            let behavior = if type != nil {
                catalog.ConfiguredBehaviorId(model, plan?.DeclaredModelId, type)
            } else { model }
            let (row, _) = catalog.FindBehaviorMatch(behavior, type)
            if catalog.InList(CatalogList.SubagentOnly, behavior, row) ||
                (model != behavior && catalog.IsSubagentOnly(model, type)) {
                throw Invalid("model is only available to subagents.")
            }
        }

        private func ExplicitModel(options JsonElement?) string? {
            if options != nil && options.Value.TryGetProperty("model", out let model) && model.ValueKind == JsonValueKind.String {
                try { return model.GetString() }
                catch (InvalidOperationException) { return nil }
            }
            return nil
        }
    }
}
