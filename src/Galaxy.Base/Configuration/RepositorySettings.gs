package Galaxy.Base.Configuration

import System
import System.Collections.Generic
import System.IO
import System.Text.Json

internal sealed class RepositorySettings(settings SettingsSnapshot, modelPath string?, effortPath string?) {
    internal let Settings SettingsSnapshot = settings

    internal func ShadowingFile(key string) string? ->
        switch SettingsRegistry.Product.Root.Find(key)?.Name {
            case "model": modelPath
            case "effortLevel": effortPath
            default: nil
        }
}

internal shared class RepositorySettingsResolver {
    internal const MaximumBytes int32 = 1024 * 1024
    private let layers []string = []string{
        ".claude/settings.json", ".claude/settings.local.json",
        ".galaxy/settings.json", ".galaxy/settings.local.json"
    }

    internal func WritePath(cwd string, local bool) string ->
        Path.GetFullPath(layers[if local { 3 } else { 2 }], Path.GetFullPath(cwd))

    internal func OpenForWrite(cwd string, local bool, clock TimeProvider) SettingsFile ->
        SettingsFile(WritePath(cwd, local), clock, repository: true)

    internal func Resolve(cwd string?, enableConfigDiscovery bool, trusted bool,
                          read Func[string, int32, ReadOnlyMemory[uint8]?]?, includeClaude bool = true) RepositorySettings {
        let values = OrderedDictionary[string, JsonElement](StringComparer.Ordinal)
        let problems = List[ConfigurationProblem]()
        var modelPath string? = nil
        var effortPath string? = nil
        if cwd != nil && enableConfigDiscovery && trusted && read != nil {
            ArgumentException.ThrowIfNullOrEmpty(cwd)
            let root = Path.GetFullPath(cwd)
            for var index = (if includeClaude { 0 } else { 2 }); index < layers.Length; index++ {
                let path = Path.GetFullPath(layers[index], root)
                var bytes ReadOnlyMemory[uint8]?
                try {
                    bytes = read(path, MaximumBytes)
                } catch (e Exception) when (e is IOException or UnauthorizedAccessException) {
                    problems.Add(ConfigurationProblem(ConfigurationProblemCodes.UnreadableFile, ConfigurationSource.Repo, path, nil))
                    continue
                }
                if bytes == nil { continue }
                if bytes.Value.Length > MaximumBytes {
                    problems.Add(ConfigurationProblem(ConfigurationProblemCodes.OversizedFile, ConfigurationSource.Repo, path, nil))
                    continue
                }
                let parsed = SettingsProjection(path, SettingsRegistry.Product, ConfigurationSource.Repo, repository: true).Read(bytes)
                for problem in parsed.Problems {
                    if problem.Code != ConfigurationProblemCodes.UnknownKey { problems.Add(problem) }
                }
                for entry in parsed.Values {
                    if !Allowed(entry.Key) || (index < 2 && !(entry.Key is "disableAllHooks" or "enabledPlugins" or
                                                               "extraKnownMarketplaces" or "hooks")) {
                        Unsupported(problems, path, entry.Key)
                        continue
                    }
                    var value = entry.Value
                    if entry.Key is "permissions" or "verifier" {
                        if value.ValueKind != JsonValueKind.Object {
                            if entry.Key == "verifier" { Unsupported(problems, path, entry.Key) }
                            continue
                        }
                        let fields = OrderedDictionary[string, JsonElement](StringComparer.Ordinal)
                        for field in value.EnumerateObject() {
                            let name = PersistenceJson.DecodeName(field)
                            let allowed = if entry.Key == "permissions" {
                                name is "disableBypassPermissionsMode" or "disableAssistedPermissionsMode"
                            } else { name is "rules" or "formatters" }
                            if allowed { fields.Add(name, field.Value) }
                            else { Unsupported(problems, path, entry.Key + "." + name) }
                        }
                        if fields.Count == 0 { continue }
                        value = SettingsInput.EncodeObject(fields)
                    }
                    if IsDirectoryKey(entry.Key) {
                        if value.ValueKind != JsonValueKind.Array {
                            problems.Add(ConfigurationProblem(ConfigurationProblemCodes.InvalidValue, ConfigurationSource.Repo,
                                path, entry.Key))
                            continue
                        }
                        value = Directories(root, value, problems, path, entry.Key)
                    }
                    if entry.Key is "model" or "effortLevel" {
                        if value.ValueKind != JsonValueKind.String {
                            problems.Add(ConfigurationProblem(ConfigurationProblemCodes.InvalidValue, ConfigurationSource.Repo,
                                path, entry.Key))
                            continue
                        }
                        if entry.Key == "model" { modelPath = path } else { effortPath = path }
                    }
                    SettingsMerge.Add(values, entry.Key, value, SettingsMergeKind.RepositoryStack)
                }
            }
        }
        return RepositorySettings(SettingsSnapshot(values, problems), modelPath, effortPath)
    }

    private func Unsupported(problems List[ConfigurationProblem], path string, key string) ->
        problems.Add(ConfigurationProblem(ConfigurationProblemCodes.UnsupportedRepoKey, ConfigurationSource.Repo, path, key))

    private func Allowed(key string) bool ->
        (key is "includeCoAuthoredBy" or "model" or "effortLevel" or "contextTier" or "respectGitignore" or
            "deniedUrls" or "disabledMcpServers" or "disabledSkills" or "enabledPlugins" or "extraKnownMarketplaces" or
            "disableAllHooks" or "hooks" or "permissions" or "strictKnownMarketplaces" or "verifier") || IsDirectoryKey(key)

    internal func IsDirectoryKey(key string) bool ->
        key is "skillDirectories" or "agentDirectories" or "instructionDirectories" or "hookDirectories"

    private func Directories(root string, value JsonElement, problems List[ConfigurationProblem],
                             path string, key string) JsonElement {
        return SettingsInput.Encode(writer -> {
            writer.WriteStartArray()
            for entry in value.EnumerateArray() {
                if entry.ValueKind == JsonValueKind.String {
                    let relative = PersistenceJson.DecodeString(entry)
                    if relative.Length != 0 && !relative.Contains('\0') && IsWellFormed(relative) && !Path.IsPathRooted(relative) {
                        let full = WithinRoot(root, relative)
                        if full != nil {
                            writer.WriteStringValue(full)
                            continue
                        }
                    }
                }
                problems.Add(ConfigurationProblem(ConfigurationProblemCodes.InvalidValue, ConfigurationSource.Repo, path, key))
            }
            writer.WriteEndArray()
        })
    }

    private func IsWellFormed(value string) bool {
        for var index = 0; index < value.Length; index++ {
            if !char.IsSurrogate(value[index]) { continue }
            if !char.IsSurrogatePair(value, index) { return false }
            index++
        }
        return true
    }

    private func WithinRoot(root string, relative string) string? {
        try {
            let full = Path.GetFullPath(relative, root)
            let back = Path.GetRelativePath(root, full)
            return if !Path.IsPathRooted(back) && back != ".." &&
                !back.StartsWith(".." + Path.DirectorySeparatorChar, StringComparison.Ordinal) { full } else { nil }
        } catch (e Exception) when (e is ArgumentException or IOException or NotSupportedException) {
            return nil
        }
    }
}
