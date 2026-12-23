package Galaxy.Runtime.Core

import System
import System.Text.Json
import System.Text.Json.Serialization

@JsonConverter(typeof(ProviderCredentialConverter))
internal sealed class ProviderCredential(header FetchHeader) {
    internal func ForRequest() FetchHeader -> header
}

internal sealed class ProviderCredentialConverter : JsonConverter[ProviderCredential] {
    public init() {}

    public override prop HandleNull bool -> true

    public override func Read(ref reader Utf8JsonReader, typeToConvert Type,
                              options JsonSerializerOptions) ProviderCredential ->
        throw NotSupportedException("Provider credentials cannot be deserialized.")

    public override func Write(writer Utf8JsonWriter, value ProviderCredential, options JsonSerializerOptions) ->
        throw NotSupportedException("Provider credentials cannot be serialized.")
}
