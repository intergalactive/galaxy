package Galaxy.Runtime.Core

import Galaxy.Base
import Galaxy.Contracts
import System
import System.Globalization
import System.Security.Cryptography
import System.Text.Json
import System.Text.Json.Serialization
import System.Text.Json.Serialization.Metadata
import System.Threading
import System.Threading.Tasks

internal sealed class ServerQueries {
    internal const StatusMethod string = "status.get"
    internal const SchemaMethod string = "runtime.getSchema"
    internal let BundleDigest string
    private let bundle JsonElement
    private let clock TimeProvider
    private let schemaResult JsonTypeInfo[RuntimeGetSchemaResult]

    internal init(clock TimeProvider) {
        this.clock = clock
        let bytes = ContractSchemaBundle.GetBundleBytes()
        BundleDigest = "sha256:" + Convert.ToHexStringLower(SHA256.HashData(bytes))
        bundle = JsonElement.Parse(bytes)
        let options = JsonSerializerOptions()
        options.Converters.Add(RawDocumentConverter())
        schemaResult = RpcJsonContext(options).RuntimeGetSchemaResult
    }

    internal func Register(registry NativeHandlerRegistry) {
        registry.RegisterServer("ping", Ping)
        registry.RegisterServer(SchemaMethod, GetSchema)
        registry.RegisterEngineHandled("server", StatusMethod)
    }

    private func Ping(args JsonElement, token CancellationToken) Task[JsonElement] {
        token.ThrowIfCancellationRequested()
        if !(args.ValueKind is JsonValueKind.Object or JsonValueKind.Undefined) {
            throw InvalidParams()
        }
        let message = ReadString(args, "message")
        let result = PingResult{
            Message: if string.IsNullOrEmpty(message) { "pong" } else { "pong: $message" },
            Timestamp: clock.GetUtcNow().UtcDateTime.ToString("O", CultureInfo.InvariantCulture),
            ProtocolVersion: ContractInfo.ProtocolVersion
        }
        return Task.FromResult(JsonSerializer.SerializeToElement(result, RpcJsonContext.Default.PingResult))
    }

    internal func GetStatus(args JsonElement, token CancellationToken) Task[JsonElement] {
        token.ThrowIfCancellationRequested()
        if !(args.ValueKind is JsonValueKind.Object or JsonValueKind.Undefined) {
            throw InvalidParams()
        }
        let result = StatusGetResult{Version: BuildIdentity.Version, ProtocolVersion: ContractInfo.ProtocolVersion}
        return Task.FromResult(JsonSerializer.SerializeToElement(result, RpcJsonContext.Default.StatusGetResult))
    }

    private func GetSchema(args JsonElement, token CancellationToken) Task[JsonElement] {
        token.ThrowIfCancellationRequested()
        let name = ReadString(args, "name")
        if name == nil { throw InvalidParams() }
        let (digest, document) = switch name {
            case RuntimeGetSchemaParamsName.Api: ReadDocument(name, ContractSchemaBundle.ApiDigest)
            case RuntimeGetSchemaParamsName.SessionEvents: ReadDocument(name, ContractSchemaBundle.SessionEventsDigest)
            case RuntimeGetSchemaParamsName.LifecycleDiagnostics: ReadDocument(name, ContractSchemaBundle.LifecycleDiagnosticsDigest)
            case RuntimeGetSchemaParamsName.Bundle: (BundleDigest, bundle)
            default: throw InvalidParams()
        }
        let result = RuntimeGetSchemaResult{Name: name, Digest: digest, Schema: document}
        return Task.FromResult(JsonSerializer.SerializeToElement(result, schemaResult))
    }

    private func ReadDocument(name string, digest string) (string, JsonElement) ->
        (digest, JsonElement.Parse(ContractSchemaBundle.GetDocumentBytes(name)))

    private func ReadString(args JsonElement, key string) string? {
        if args.ValueKind != JsonValueKind.Object || !args.TryGetProperty(key, out let value) { return nil }
        if value.ValueKind != JsonValueKind.String { throw InvalidParams() }
        return value.GetString()
    }

    private func InvalidParams() StructuredRequestException ->
        StructuredRequestException(RequestErrorEnvelope(RequestErrorCode.InvalidParams, "Invalid params", nil))

    private sealed class RawDocumentConverter : JsonConverter[JsonElement] {
        public override func Read(ref reader Utf8JsonReader, typeToConvert Type, options JsonSerializerOptions) JsonElement ->
            JsonElement.ParseValue(ref reader)

        public override func Write(writer Utf8JsonWriter, value JsonElement, options JsonSerializerOptions) ->
            writer.WriteRawValue(value.GetRawText(), skipInputValidation: true)
    }
}
