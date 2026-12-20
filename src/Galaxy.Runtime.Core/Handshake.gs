package Galaxy.Runtime.Core

import Galaxy.Base
import Galaxy.Base.Configuration
import Galaxy.Base.Redaction
import Galaxy.Contracts
import System
import System.Collections.Generic
import System.IO
import System.Linq
import System.Text.Json
import System.Text.RegularExpressions
import System.Threading
import System.Threading.Tasks

internal data class PreparedHandshake(Result ConnectResult, Client ConnectedClient)

internal shared class Handshake {
    internal const Method string = "connect"
    private let versionLike Regex = Regex("\\A[0-9]+(?:\\.[0-9]+)+(?:-[0-9A-Za-z.-]+)?(?:\\+[0-9A-Za-z.-]+)?\\z",
        RegexOptions.CultureInvariant | RegexOptions.NonBacktracking)

    internal func Register(registry NativeHandlerRegistry, filter RedactionFilter) {
        registry.RegisterEngineHandled("server", Method)
        registry.RegisterServer("secrets.addFilterValues", (args, token) -> AddFilterValues(filter, args, token))
    }

    internal func RequestsOptIn(args JsonElement) bool -> Member(args, "experimental").ValueKind == JsonValueKind.True

    internal func Connect(connection ConnectionScope, args JsonElement, token CancellationToken) PreparedHandshake {
        token.ThrowIfCancellationRequested()
        if !(args.ValueKind is JsonValueKind.Object or JsonValueKind.Undefined or JsonValueKind.Null) {
            throw InvalidParams()
        }
        let purpose = ReadString(args, "purpose")
        if purpose != nil && purpose != "mcp-server" { throw InvalidParams() }
        let experimental = Member(args, "experimental")
        if !(experimental.ValueKind is JsonValueKind.Undefined or JsonValueKind.True or JsonValueKind.False) {
            throw InvalidParams()
        }
        let identity = ReadIdentity(Member(args, "clientInfo"))
        let kinds = ReadStrings(Member(args, "supportedTaskKinds"), optional: true)
        for kind in kinds {
            if !(kind is ConnectTaskKind.Agent or ConnectTaskKind.Shell or ConnectTaskKind.Client) { throw InvalidParams() }
        }
        let _ = ReadStrings(Member(args, "encodings"), optional: true)

        let engine = connection.Engine
        let config = DescribeLaunch(engine)
        token.ThrowIfCancellationRequested()
        let client = ConnectedClient(identity, Array.IndexOf(kinds, "client") >= 0, purpose,
            RequestsOptIn(args), Array.AsReadOnly(kinds))
        return PreparedHandshake(ConnectResult{
            Ok: true,
            ProtocolVersion: ContractInfo.ProtocolVersion,
            Version: BuildIdentity.Version,
            TaskKinds: List[ConnectTaskKind]{ConnectTaskKind(ConnectTaskKind.Agent), ConnectTaskKind(ConnectTaskKind.Shell)},
            Encoding: ConnectResultEncoding(ConnectResultEncoding.Json),
            Framing: ConnectFraming(connection.WireFraming),
            ContractDigest: engine.Queries!!.BundleDigest,
            RuntimeConfiguration: config
        }, client)
    }

    private func DescribeLaunch(engine EngineScope) RuntimeConfiguration {
        let launch = engine.LaunchConfiguration
        let data = launch.DataDirectory
        let log = launch.LogDirectory
        if data == nil || !Path.IsPathFullyQualified(data) || launch.ConfigSources.Any(p -> !Path.IsPathFullyQualified(p)) ||
           (log != nil && !Path.IsPathFullyQualified(log)) {
            throw InvalidOperationException("The engine has no validated absolute launch paths.")
        }
        let framing = switch launch.Framing {
            case LaunchFraming.ContentLength: ConnectFraming.ContentLength
            case LaunchFraming.Ndjson: ConnectFraming.Ndjson
            case LaunchFraming.WebSocket: ConnectFraming.Websocket
            default: throw InvalidOperationException("Unknown launch framing.")
        }
        let secretStore = switch launch.SecretStore {
            case SecretStoreKind.Memory: RuntimeConfigurationSecretStore.Memory
            case SecretStoreKind.File: RuntimeConfigurationSecretStore.File
            case SecretStoreKind.EncryptedFile: RuntimeConfigurationSecretStore.EncryptedFile
            case SecretStoreKind.OsKeychain: RuntimeConfigurationSecretStore.OsKeychain
            default: throw InvalidOperationException("Unknown launch secret store.")
        }
        let proxy = switch launch.ProxyMode {
            case ProxyMode.Environment: RuntimeConfigurationProxyMode.Environment
            case ProxyMode.Ambient: RuntimeConfigurationProxyMode.Ambient
            default: throw InvalidOperationException("Unknown launch proxy mode.")
        }
        let managed = List[ManagedPolicySource](engine.ManagedPolicySources.Length)
        for (kind, location) in engine.ManagedPolicySources {
            managed.Add(ManagedPolicySource{
                Kind: if kind == nil { nil } else { ManagedPolicySourceKind(kind) },
                Location: location
            })
        }
        return RuntimeConfiguration{
            DataDirectory: data,
            ConfigSources: List[string](launch.ConfigSources),
            SecretStore: RuntimeConfigurationSecretStore(secretStore),
            ProxyMode: RuntimeConfigurationProxyMode(proxy),
            Logging: RuntimeLogging{
                Level: RuntimeLoggingLevel(launch.LogLevel.ToString().ToLowerInvariant()),
                Directory: log ?? Path.Combine(data, "logs"),
                FileLogging: launch.FileLoggingEnabled && launch.LogLevel != RuntimeLogLevel.None
            },
            ManagedPolicySources: managed,
            RuntimeVersion: BuildIdentity.Version,
            Framing: ConnectFraming(framing),
            Offline: RuntimeOffline{
                Enabled: launch.Offline,
                AllowedHosts: if launch.Offline { List[string](launch.OfflineAllowedHosts) } else { List[string]() }
            },
            OwnerlessSessionSeconds: launch.KeepOwnerlessSessions.Ticks / TimeSpan.TicksPerSecond,
            Automations: launch.AutomationsEnabled
        }
    }

    private func AddFilterValues(filter RedactionFilter, args JsonElement, token CancellationToken) Task[JsonElement] {
        token.ThrowIfCancellationRequested()
        let values = ReadStrings(Member(args, "values"), optional: false)
        token.ThrowIfCancellationRequested()
        if !filter.AddClientValues(values) { throw InvalidParams() }
        return Task.FromResult(JsonSerializer.SerializeToElement(SecretsAddFilterValuesResult(),
            RpcJsonContext.Default.SecretsAddFilterValuesResult))
    }

    private func ReadIdentity(value JsonElement) JsonElement? {
        if value.ValueKind is JsonValueKind.Undefined or JsonValueKind.Null { return nil }
        if value.ValueKind != JsonValueKind.Object { throw InvalidParams() }
        let identity = ConnectClientInfo{
            EditorName: ReadString(value, "editorName", allowNull: true),
            EditorVersion: ReadVersion(value, "editorVersion"),
            ExtensionName: ReadString(value, "extensionName", allowNull: true),
            ExtensionVersion: ReadVersion(value, "extensionVersion")
        }
        return JsonSerializer.SerializeToElement(identity, RpcJsonContext.Default.ConnectClientInfo)
    }

    private func ReadVersion(args JsonElement, field string) string? {
        let version = ReadString(args, field, allowNull: true)
        return if version != nil && versionLike.IsMatch(version) { version } else { nil }
    }

    private func ReadString(args JsonElement, field string, allowNull bool = false) string? {
        let value = Member(args, field)
        if value.ValueKind == JsonValueKind.Undefined || (allowNull && value.ValueKind == JsonValueKind.Null) { return nil }
        if value.ValueKind != JsonValueKind.String { throw InvalidParams() }
        return value.GetString()
    }

    private func ReadStrings(value JsonElement, optional bool) []string {
        if optional && value.ValueKind == JsonValueKind.Undefined { return Array.Empty[string]() }
        if value.ValueKind != JsonValueKind.Array { throw InvalidParams() }
        let strings = List[string](value.GetArrayLength())
        for item in value.EnumerateArray() {
            if item.ValueKind != JsonValueKind.String { throw InvalidParams() }
            strings.Add(item.GetString()!!)
        }
        return strings.ToArray()
    }

    private func Member(args JsonElement, field string) JsonElement {
        if args.ValueKind == JsonValueKind.Object && args.TryGetProperty(field, out let value) { return value }
        return default(JsonElement)
    }

    private func InvalidParams() StructuredRequestException ->
        StructuredRequestException(RequestErrorEnvelope(RequestErrorCode.InvalidParams, "Invalid params", nil))
}
