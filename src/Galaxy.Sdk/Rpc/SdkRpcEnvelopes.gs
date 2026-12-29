package Galaxy.Sdk

import System
import System.Text.Json
import System.Text.Json.Serialization

internal class SdkOutboundRequest {
    @JsonPropertyName("jsonrpc")
    public prop Version string -> "2.0"
    @JsonPropertyName("id")
    public prop Id int64 { get; }
    @JsonPropertyName("method")
    public prop Method string { get; }
    @JsonPropertyName("params")
    @JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)
    public prop Parameters JsonElement? { get; }
    @JsonPropertyName("galaxyWrappedResponseSchema")
    @JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingDefault)
    public prop WrappedResponseSchema bool { get; }

    public init(id int64, method string, parameters JsonElement?, wrappedResponseSchema bool = false) {
        Id = id
        Method = method
        Parameters = parameters
        WrappedResponseSchema = wrappedResponseSchema
    }
}

internal class SdkOutboundCancellation {
    @JsonPropertyName("jsonrpc")
    public prop Version string -> "2.0"
    @JsonPropertyName("method")
    public prop Method string -> "$/cancelRequest"
    @JsonPropertyName("params")
    public prop Parameters SdkCancellationId { get; }

    public init(parameters SdkCancellationId) {
        Parameters = parameters
    }
}

internal class SdkCancellationId {
    @JsonPropertyName("id")
    public prop Id int64 { get; }

    public init(id int64) {
        Id = id
    }

    internal class SdkCallbackReply {
        @JsonPropertyName("jsonrpc")
        public prop Version string -> "2.0"
        @JsonPropertyName("id")
        @JsonConverter(typeof(SdkRawIdConverter))
        public prop Id JsonElement { get; }
        @JsonPropertyName("result")
        @JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)
        public prop Result JsonElement? { get; }
        @JsonPropertyName("error")
        @JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)
        public prop Error SdkCallbackError? { get; }

        public init(id JsonElement, result JsonElement?, error SdkCallbackError?) {
            Id = id
            Result = result
            Error = error
        }

        internal class SdkRawIdConverter : JsonConverter[JsonElement] {
            public override func Read(ref reader Utf8JsonReader, typeToConvert Type, options JsonSerializerOptions) JsonElement {
                using let document = JsonDocument.ParseValue(ref reader)
                return document.RootElement.Clone()
            }

            public override func Write(writer Utf8JsonWriter, value JsonElement, options JsonSerializerOptions) {
                writer.WriteRawValue(value.GetRawText(), skipInputValidation: true)
            }
        }

        shared {
            internal func Failure(id JsonElement, method string) SdkCallbackReply ->
                SdkCallbackReply(id, nil, SdkCallbackError(-32603, SdkErrorMessages.RequestFailedWithoutDetails(method)))

            internal func SerializationFailure(id JsonElement) SdkCallbackReply ->
                Failure(id, "callback")
        }
    }

    internal class SdkCallbackError {
        @JsonPropertyName("code")
        public prop Code int32 { get; }
        @JsonPropertyName("message")
        public prop Message string { get; }

        public init(code int32, message string) {
            Code = code
            Message = message
        }
    }
}
