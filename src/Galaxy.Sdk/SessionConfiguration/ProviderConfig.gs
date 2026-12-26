package Galaxy.Sdk

import Galaxy.Contracts
import System
import System.Collections.Generic
import System.Text.Json

public sealed class ProviderConfig {
    public prop Type string?
    public prop WireApi string?
    public prop BaseUrl string?
    public prop ApiKey string?
    public prop ApiKeyCommand string?
    public prop BearerToken string?
    public prop Headers IReadOnlyDictionary[string, string]?
    public prop ModelId string?
    public prop WireModel string?
    public prop MaxPromptTokens int64?
    public prop MaxContextWindowTokens int64?
    public prop MaxOutputTokens int64?
    public prop Azure AzureProviderConfig?

    internal func ToWire() JsonElement {
        let type = Type ?? "openai"
        if type is not ("openai" or "azure" or "anthropic" or "google" or "google-vertex" or
                        "openrouter" or "anthropic-bedrock" or "anthropic-vertex") {
            throw ArgumentException("Unsupported single-provider type.", nameof(Type))
        }
        let api = WireApi
        if api is not (nil or "completions" or "messages") ||
           (api == "messages" && type is ("openai" or "azure")) {
            throw ArgumentException("Unsupported wire API for this provider type.", nameof(WireApi))
        }
        let url = BaseUrl
        if url == nil {
            if type is ("openai" or "azure" or "anthropic") {
                throw ArgumentException("An endpoint is required for this provider type.", nameof(BaseUrl))
            }
        } else if !Uri.TryCreate(url, UriKind.Absolute, out let endpoint) ||
                  endpoint.Scheme is not ("http" or "https") || endpoint.Host.Length == 0 ||
                  endpoint.UserInfo.Length != 0 || endpoint.Fragment.Length != 0 ||
                  (endpoint.HostNameType == UriHostNameType.IPv6 && endpoint.DnsSafeHost.IndexOf('%') >= 0) {
            throw ArgumentException("Use an absolute HTTP(S) endpoint without user information, a fragment or an IPv6 scope ID.", nameof(BaseUrl))
        }
        let command = ApiKeyCommand
        if string.IsNullOrWhiteSpace(BearerToken) && command != nil && !IsExecutablePath(command) {
            throw ArgumentException("Use an absolute executable path, without arguments.", nameof(ApiKeyCommand))
        }
        if type == "azure" && string.IsNullOrWhiteSpace(ApiKey) &&
            string.IsNullOrWhiteSpace(BearerToken) && command == nil {
            throw ArgumentException("Azure requires an API key, key command or bearer token.", nameof(Azure))
        }
        ValidateLimit(MaxPromptTokens, nameof(MaxPromptTokens))
        ValidateLimit(MaxContextWindowTokens, nameof(MaxContextWindowTokens))
        ValidateLimit(MaxOutputTokens, nameof(MaxOutputTokens))
        let wire = Galaxy.Contracts.ProviderConfig{
            Type: if let specified = Type { ProviderConfigType(specified) } else { nil },
            WireApi: if api == nil { nil } else { ProviderConfigWireApi(api) },
            BaseUrl: url, ApiKey: ApiKey, ApiKeyCommand: command, BearerToken: BearerToken,
            Headers: CopyHeaders(Headers), ModelId: ModelId, WireModel: WireModel,
            MaxPromptTokens: MaxPromptTokens, MaxContextWindowTokens: MaxContextWindowTokens,
            MaxOutputTokens: MaxOutputTokens,
            Azure: if let azure = Azure { ProviderAzureConfig{ApiVersion: azure.ApiVersion} } else { nil }
        }
        return JsonSerializer.SerializeToElement(wire, RpcJsonContext.Default.ProviderConfig)
    }

    shared {
        private func ValidateLimit(value int64?, name string) {
            if value != nil && value <= 0 { throw ArgumentOutOfRangeException(name) }
        }

        private func IsExecutablePath(value string) bool {
            // The endpoint can run on a different OS. File existence is checked only by the runtime.
            if value.IndexOf('\0') >= 0 || value.EndsWith("/", StringComparison.Ordinal) ||
                value.EndsWith("\\", StringComparison.Ordinal) { return false }
            return value.StartsWith("/", StringComparison.Ordinal) ||
                (value.Length > 3 && IsAsciiLetter(value[0]) && value[1] == ':' && value[2] is ('\\' or '/')) ||
                (value.StartsWith("\\\\", StringComparison.Ordinal) &&
                 value.Split([]char{'\\'}, StringSplitOptions.RemoveEmptyEntries).Length >= 3)
        }

        private func IsAsciiLetter(c char) bool -> c is (>= 'a' and <= 'z') or (>= 'A' and <= 'Z')

        private func CopyHeaders(values IReadOnlyDictionary[string, string]?) Dictionary[string, string]? {
            if values == nil { return nil }
            let result = Dictionary[string, string](StringComparer.Ordinal)
            for entry in values {
                if entry.Key.Length == 0 || entry.Value == nil {
                    throw ArgumentException("Provider headers require a field name and value.", nameof(Headers))
                }
                for c in entry.Key {
                    if !IsAsciiLetter(c) && !(c is >= '0' and <= '9') && "!#$%&'*+-.^_`|~".IndexOf(c) < 0 {
                        throw ArgumentException("Invalid provider header field name.", nameof(Headers))
                    }
                }
                for c in entry.Value {
                    if (c < ' ' && c != '\t') || c == '\u007f' {
                        throw ArgumentException("Invalid provider header field value.", nameof(Headers))
                    }
                }
                result.Add(entry.Key, entry.Value)
            }
            return result
        }
    }
}

public sealed class AzureProviderConfig {
    public prop ApiVersion string?
}
