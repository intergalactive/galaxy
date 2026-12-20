package Galaxy.Base.Configuration

import System
import System.Buffers
import System.Collections.Generic
import System.Collections.ObjectModel
import System.Text.Json
import System.Threading
import System.Threading.Tasks

public shared class ConfigurationSource {
    public const User string = "user"
    public const Repo string = "repo"
    public const Local string = "local"
}

public shared class ConfigurationProblemCodes {
    public const MalformedFile string = "malformed-file"
    public const UnknownKey string = "unknown-key"
    public const UnsupportedRepoKey string = "unsupported-repo-key"
    public const InvalidValue string = "invalid-value"
    public const UnreadableFile string = "unreadable-file"
    public const OversizedFile string = "oversized-file"
}

public data class ConfigurationProblem(Code string, Source string, Path string, Key string?,
                                       Line int64? = nil, ByteOffset int64? = nil)

public interface IConfigSection {
    func Get(key string) JsonElement?;
}

public interface IConfigSecretStore {
    func ReadAsync(service string, account string, cancellationToken CancellationToken) Task[string?];
    func WriteAsync(service string, account string, value string, cancellationToken CancellationToken) Task;
}

public sealed class EnvironmentConfigSection(read Func[string, string?]) : IConfigSection {
    public func Get(key string) JsonElement? {
        let value = read(key)
        if value == nil { return nil }
        let buffer = ArrayBufferWriter[uint8]()
        using let writer = Utf8JsonWriter(buffer)
        writer.WriteStringValue(value)
        writer.Flush()
        return JsonElement.Parse(buffer.WrittenSpan)
    }
}

public sealed class CompositeConfigSection : IConfigSection {
    private let owners IReadOnlyDictionary[string, IConfigSection]
    public let SecretStore IConfigSecretStore?

    public init(owners IEnumerable[KeyValuePair[string, IConfigSection]], secretStore IConfigSecretStore? = nil) {
        this.owners = ReadOnlyDictionary[string, IConfigSection](Dictionary[string, IConfigSection](owners, StringComparer.Ordinal))
        SecretStore = secretStore
    }

    public func Get(key string) JsonElement? ->
        if owners.TryGetValue(key, out let owner) { owner.Get(key) } else { nil }
}
