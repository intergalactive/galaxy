package Galaxy.Base.Configuration

import Galaxy.Base.Strings
import System
import System.Collections.Generic
import System.IO

public shared class PersistenceLayout {
    public const GlobalConfig string = "config.json"
    public const UserSettings string = "settings.json"
    public const LockSuffix string = ".lock"
    public const SettingsLease string = "settings.json.lock"
    public const SessionState string = "session-state"
    public const SessionEvents string = "events.jsonl"
    public const SessionStore string = "session-store.db"
    public const Logs string = "logs"
    public const ProcessLogPattern string = "process-<ms>-<pid>.log"
    public const ProcessLogSegmentPattern string = "process-<ms>-<pid>.<n>.log"
    public const AhpLogPattern string = "process-<ms>-<pid>-ahp[-<uuid>].log"
    public const ExtensionLogPattern string = "process-<ms>-<pid>-ext-<extensionId>.log"
    public const Permissions string = "permissions-config.json"
    public const SessionManagement string = "session-management"
    public const LocalModels string = "local-models"
    public const LocalModelServers string = "servers.json"
    public const Cache string = "cache"
    public const McpToolsCache string = "mcp-tools"
    public const McpSkillsCache string = "mcp-skills"
    public const Secrets string = "secrets"
    public const SecretStore string = "store.json"
    public const SecretKey string = "key.json"
    public const WindowsSecretKey string = "key.dpapi"
    public const Automations string = "automations"
    public const Worktrees string = "worktrees"
    public const Run string = "run"
    public const RuntimeSocketPattern string = "rt-<random>.sock"
    public const RuntimePipePattern string = "\\\\.\\pipe\\galaxy-<random>"
    public const RuntimeLeasePattern string = "lease-<runtimeInstanceId>.json"
    public const RuntimeRegistryPattern string = "registry-<pid>.json"
    public const DaemonLock string = "daemon.lock"
    public const DaemonRegistry string = "daemon.json"
    public const Remote string = "remote"
    public const RemoteDevices string = "devices.json"
    public const GatewayLock string = "gateway.lock"
    public const Tls string = "tls"
    public const UpdateCheck string = "update-check-state.json"
    public const McpConfig string = "mcp-config.json"
    public const Providers string = "providers.json"
    public const Keybindings string = "keybindings.json"
    public const Themes string = "themes"
    public const ModelCatalog string = "modelCatalog.json"
    public const GalaxyInstructions string = "galaxy-instructions.md"
    public const Instructions string = "instructions"
    public const Skills string = "skills"
    public const Agents string = "agents"
    public const Hooks string = "hooks"
    public const Lsp string = "lsp.json"
    public const Tgrep string = "tgrep.json"
    private let privateDirectoryMode UnixFileMode = UnixFileMode(0x1C0)

    public func EntryPath(root string, type string, isConfig bool, subEntry string? = nil) string {
        RequireSegment(type)
        let stem = type + (if isConfig { "-config" } else { "-state" })
        if subEntry != nil {
            RequireSegment(subEntry)
            return Path.Combine(root, stem, subEntry + ".json")
        }
        return Path.Combine(root, (if isConfig && (type == "config" || type == "settings") { type } else { stem }) + ".json")
    }

    public func UserWritePath(launch LaunchConfiguration, firstSegment string, segments IEnumerable[string]? = nil) string {
        if launch.ConfigSources.IsDefaultOrEmpty { throw InvalidOperationException(InterfaceStrings.Format(StringKeys.S13_001)) }
        RequireSegment(firstSegment)
        let root = launch.ConfigSources[0]
        if !Path.IsPathFullyQualified(root) { throw ArgumentException("The first config source must be absolute.", "launch") }
        var path = Path.Combine(root, firstSegment)
        if segments != nil {
            for segment in segments {
                RequireSegment(segment)
                path = Path.Combine(path, segment)
            }
        }
        return path
    }

    public func OpenUserSettingsForWrite(launch LaunchConfiguration, clock TimeProvider) JsonFileStore ->
        JsonFileStore(UserWritePath(launch, UserSettings), clock, false, settings: SettingsRegistry.Product.Root)

    public func OpenGlobalState(dataDirectory string, clock TimeProvider) JsonFileStore ->
        JsonFileStore(Path.Combine(dataDirectory, GlobalConfig), clock, true)

    public func CreatePrivateDirectory(path string) DirectoryInfo {
        if OperatingSystem.IsWindows() { return Directory.CreateDirectory(path) }
        return Directory.CreateDirectory(path, privateDirectoryMode)
    }

    private func RequireSegment(segment string) {
        if string.IsNullOrEmpty(segment) || segment == "." || segment == ".." ||
            segment.Contains('/') || segment.Contains('\\') || segment.IndexOfAny(Path.GetInvalidFileNameChars()) >= 0 ||
            (OperatingSystem.IsWindows() && (segment.EndsWith(' ') || segment.EndsWith('.'))) {
            throw ArgumentException("Expected a single persistence path component.", "segment")
        }
    }
}
