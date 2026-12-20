package Galaxy.Sdk

import Galaxy.Base.Protocol
import System
import System.Collections.Generic
import System.IO
import System.Text.Json

internal shared class SdkHandshake {
    internal func ConnectParameters(connection RuntimeConnection, identity ClientIdentity?, experimental bool) JsonElement ->
        WriteObject(writer -> {
            let url = connection.Url
            let tokenAllowed = connection.Kind == RuntimeConnectionKind.Tcp ||
                (connection.Kind == RuntimeConnectionKind.Uri && url != nil &&
                    (RuntimeAddress.Parse(url) != nil || url.StartsWith("ws://", StringComparison.OrdinalIgnoreCase) ||
                    url.StartsWith("wss://", StringComparison.OrdinalIgnoreCase)))
            if tokenAllowed { WriteString(writer, "token", connection.ConnectionToken) }
            writer.WriteStartArray("supportedTaskKinds")
            writer.WriteStringValue("agent")
            writer.WriteStringValue("client")
            writer.WriteStringValue("shell")
            writer.WriteEndArray()
            if let client = identity {
                writer.WriteStartObject("clientInfo")
                WriteString(writer, "editorName", client.EditorName)
                WriteString(writer, "editorVersion", client.EditorVersion)
                WriteString(writer, "extensionName", client.ExtensionName)
                WriteString(writer, "extensionVersion", client.ExtensionVersion)
                writer.WriteEndObject()
            }
            if experimental { writer.WriteBoolean("experimental", true) }
        })

    internal func PingParameters(message string) JsonElement -> WriteObject(writer -> writer.WriteString("message", message))

    private func WriteObject(write Action[Utf8JsonWriter]) JsonElement {
        using let stream = MemoryStream()
        using let writer = Utf8JsonWriter(stream)
        writer.WriteStartObject()
        write.Invoke(writer)
        writer.WriteEndObject()
        writer.Flush()
        using let document = JsonDocument.Parse(stream.ToArray())
        return document.RootElement.Clone()
    }

    private func WriteString(writer Utf8JsonWriter, name string, value string?) {
        if value != nil { writer.WriteString(name, value) }
    }

    internal func Read(result JsonElement) SdkHandshakeResult {
        var versionText string? = nil
        if result.ValueKind == JsonValueKind.Object && result.TryGetProperty("protocolVersion", out let protocol) &&
            protocol.ValueKind == JsonValueKind.Number {
            if protocol.TryGetInt64(out let version) {
                if version >= Limits.MinimumProtocolVersion && version <= SdkContractInfo.ProtocolVersion { return ReadMetadata(result) }
                versionText = protocol.GetRawText()
            } else {
                let text = protocol.GetRawText()
                if text.IndexOfAny([]char{'.', 'e', 'E'}) < 0 { versionText = text }
            }
        }
        throw GalaxyStartupException(SdkErrorMessages.ProtocolMismatch(versionText))
    }

    private func ReadMetadata(result JsonElement) SdkHandshakeResult {
        if !result.TryGetProperty("ok", out let ok) || ok.ValueKind != JsonValueKind.True {
            throw GalaxyStartupException("The runtime did not acknowledge the connection.")
        }
        if result.TryGetProperty("encoding", out let encoding) && encoding.GetString() != "json" {
            throw GalaxyStartupException("The SDK only negotiates JSON encoding.")
        }
        let features = List[string]()
        if result.TryGetProperty("features", out let offered) {
            for entry in offered.EnumerateArray() { features.Add(entry.GetString() ?? throw JsonException()) }
        }
        let digest = result.TryGetProperty("contractDigest", out let hash) ? hash.GetString() : nil
        let configuration = result.TryGetProperty("runtimeConfiguration", out let config) ?
            config.Deserialize(SdkHandshakeJsonContext.Default.RuntimeConfiguration) : nil
        return SdkHandshakeResult(configuration, features.AsReadOnly(), digest)
    }
}

internal data class SdkHandshakeResult(Configuration RuntimeConfiguration?, Features IReadOnlyList[string], Digest string?)
internal data class SdkConnectionRegistration(Feature string, Method string, Parameters JsonElement?)
