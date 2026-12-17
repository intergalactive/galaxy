package Galaxy.Base.Configuration

import System
import System.Collections.Generic
import System.Collections.Immutable
import System.IO

public enum SecretStoreKind {
    Memory,
    File,
    EncryptedFile,
    OsKeychain
}

public enum SecretStoreKeyKind {
    Dpapi,
    FileDescriptor,
    File
}

public class SecretStoreKeySource : IEquatable[SecretStoreKeySource] {
    public let Kind SecretStoreKeyKind
    public let FileDescriptor int32?
    public let FilePath string?

    private init(kind SecretStoreKeyKind, fileDescriptor int32?, filePath string?) {
        Kind = kind
        FileDescriptor = fileDescriptor
        FilePath = filePath
    }

    public func Equals(other SecretStoreKeySource?) bool {
        if other == nil {
            return false
        }
        return Kind == other.Kind &&
               FileDescriptor == other.FileDescriptor &&
               string.Equals(FilePath, other.FilePath, StringComparison.Ordinal)
    }

    public override func Equals(obj object?) bool {
        if obj is SecretStoreKeySource other {
            return Equals(other)
        }
        return false
    }

    public override func GetHashCode() int32 {
        return HashCode.Combine(Kind, FileDescriptor, FilePath)
    }

    public override func ToString() string {
        return switch Kind {
            case SecretStoreKeyKind.Dpapi: "dpapi"
            case SecretStoreKeyKind.FileDescriptor: "fd:${FileDescriptor!!}"
            case SecretStoreKeyKind.File: "file:${FilePath!!}"
            default: ""
        }
    }

    shared {
        private let dpapiInstance SecretStoreKeySource = SecretStoreKeySource(SecretStoreKeyKind.Dpapi, nil, nil)

        public func Dpapi() SecretStoreKeySource -> dpapiInstance

        public func FromFileDescriptor(fd int32) SecretStoreKeySource {
            if fd < 0 {
                throw ArgumentOutOfRangeException("fd", "File descriptor must be non-negative.")
            }
            return SecretStoreKeySource(SecretStoreKeyKind.FileDescriptor, fd, nil)
        }

        public func FromFile(path string) SecretStoreKeySource {
            ArgumentException.ThrowIfNullOrWhiteSpace(path, "path")
            return SecretStoreKeySource(SecretStoreKeyKind.File, nil, path)
        }
    }
}

public enum ProxyMode {
    Environment,
    Ambient
}

public enum RuntimeLogLevel {
    None,
    Error,
    Warn,
    Info,
    Debug,
    Trace
}

public shared class RuntimeLogLevelParser {
    public func TryParse(value string?, out level RuntimeLogLevel) bool {
        if value == nil {
            level = RuntimeLogLevel.Info
            return false
        }
        let normalized = value.Trim().ToLowerInvariant()
        switch normalized {
            case "none" or "off" or "silent" {
                level = RuntimeLogLevel.None
                return true
            }
            case "error" {
                level = RuntimeLogLevel.Error
                return true
            }
            case "warn" or "warning" {
                level = RuntimeLogLevel.Warn
                return true
            }
            case "info" or "default" {
                level = RuntimeLogLevel.Info
                return true
            }
            case "debug" or "verbose" {
                level = RuntimeLogLevel.Debug
                return true
            }
            case "trace" or "all" {
                level = RuntimeLogLevel.Trace
                return true
            }
            default {
                level = RuntimeLogLevel.Info
                return false
            }
        }
    }
}

public enum ReplayMode {
    Replay,
    Record,
    Rerecord
}

// Immutable per-engine launch configuration (01 §11.2).
// Set once for the runtime's lifetime; every omitted option defaults to off, none, or in-memory.
public class LaunchConfiguration {
    public let DataDirectory string?
    public let ConfigSources ImmutableArray[string]
    public let SecretStore SecretStoreKind
    public let SecretStoreKey SecretStoreKeySource?
    public let SecretStoreNewKey SecretStoreKeySource?
    public let SessionDefaultsPath string?
    public let ProxyMode ProxyMode
    public let LogLevel RuntimeLogLevel
    public let LogDirectory string?
    public let SessionIdleTimeoutSeconds int32?
    public let KeepOwnerlessSessionsSeconds int32
    public let Offline bool
    public let OfflineAllowedHosts ImmutableArray[string]
    public let AutomationsEnabled bool
    public let ReplayRecordingPath string?
    public let ReplayMode ReplayMode
    public let PluginDirectories ImmutableArray[string]
    public let AdditionalMcpConfigs ImmutableArray[string]
    public let AdditionalDirectories ImmutableArray[string]
    public let FileLoggingEnabled bool
    public let DisableEagerPowerShellResolution bool
    public let MemoryReleasePolicyEnabled bool
    public let BundledBinaryRoot string?

    internal init(
        dataDirectory string?,
        configSources ImmutableArray[string],
        secretStore SecretStoreKind,
        secretStoreKey SecretStoreKeySource?,
        secretStoreNewKey SecretStoreKeySource?,
        sessionDefaultsPath string?,
        proxyMode ProxyMode,
        logLevel RuntimeLogLevel,
        logDirectory string?,
        sessionIdleTimeoutSeconds int32?,
        keepOwnerlessSessionsSeconds int32,
        offline bool,
        offlineAllowedHosts ImmutableArray[string],
        automationsEnabled bool,
        replayRecordingPath string?,
        replayMode ReplayMode,
        pluginDirectories ImmutableArray[string],
        additionalMcpConfigs ImmutableArray[string],
        additionalDirectories ImmutableArray[string],
        fileLoggingEnabled bool,
        disableEagerPowerShellResolution bool,
        memoryReleasePolicyEnabled bool,
        bundledBinaryRoot string?
    ) {
        DataDirectory = dataDirectory
        ConfigSources = configSources
        SecretStore = secretStore
        SecretStoreKey = secretStoreKey
        SecretStoreNewKey = secretStoreNewKey
        SessionDefaultsPath = sessionDefaultsPath
        ProxyMode = proxyMode
        LogLevel = logLevel
        LogDirectory = logDirectory
        SessionIdleTimeoutSeconds = sessionIdleTimeoutSeconds
        KeepOwnerlessSessionsSeconds = keepOwnerlessSessionsSeconds
        Offline = offline
        OfflineAllowedHosts = offlineAllowedHosts
        AutomationsEnabled = automationsEnabled
        ReplayRecordingPath = replayRecordingPath
        ReplayMode = replayMode
        PluginDirectories = pluginDirectories
        AdditionalMcpConfigs = additionalMcpConfigs
        AdditionalDirectories = additionalDirectories
        FileLoggingEnabled = fileLoggingEnabled
        DisableEagerPowerShellResolution = disableEagerPowerShellResolution
        MemoryReleasePolicyEnabled = memoryReleasePolicyEnabled
        BundledBinaryRoot = bundledBinaryRoot
    }

    public prop SessionIdleTimeout TimeSpan? {
        get {
            if let seconds = SessionIdleTimeoutSeconds {
                return TimeSpan.FromSeconds(float64(seconds))
            }
            return nil
        }
    }

    public prop KeepOwnerlessSessions TimeSpan -> TimeSpan.FromSeconds(float64(KeepOwnerlessSessionsSeconds))

    public prop IsFileLoggingEffective bool -> FileLoggingEnabled && LogLevel != RuntimeLogLevel.None

    // Returns the explicit log directory if configured, or <data-dir>/logs only when file logging is active.
    public func ResolveEffectiveLogDirectory() string? {
        if !IsFileLoggingEffective {
            return nil
        }
        if let explicitDir = LogDirectory {
            return explicitDir
        }
        if let dataDir = DataDirectory {
            return Path.Combine(dataDir, "logs")
        }
        return nil
    }

    shared {
        public let Default LaunchConfiguration = LaunchConfigurationBuilder().Build()

        public func ForDataDirectory(dataDirectory string) LaunchConfiguration {
            ArgumentException.ThrowIfNullOrWhiteSpace(dataDirectory, "dataDirectory")
            return LaunchConfigurationBuilder().WithDataDirectory(dataDirectory).Build()
        }
    }
}

public class LaunchConfigurationBuilder {
    private var dataDirectory string? = nil
    private let configSources List[string] = List[string]()
    private var secretStore SecretStoreKind = SecretStoreKind.Memory
    private var secretStoreKey SecretStoreKeySource? = nil
    private var secretStoreNewKey SecretStoreKeySource? = nil
    private var sessionDefaultsPath string? = nil
    private var proxyMode ProxyMode = ProxyMode.Environment
    private var logLevel RuntimeLogLevel = RuntimeLogLevel.Info
    private var logDirectory string? = nil
    private var sessionIdleTimeoutSeconds int32? = nil
    private var keepOwnerlessSessionsSeconds int32 = 0
    private var offline bool = false
    private let offlineAllowedHosts List[string] = List[string]()
    private var automationsEnabled bool = false
    private var replayRecordingPath string? = nil
    private var replayMode ReplayMode = ReplayMode.Replay
    private let pluginDirectories List[string] = List[string]()
    private let additionalMcpConfigs List[string] = List[string]()
    private let additionalDirectories List[string] = List[string]()
    private var fileLoggingEnabled bool = false
    private var disableEagerPowerShellResolution bool = false
    private var memoryReleasePolicyEnabled bool = false
    private var bundledBinaryRoot string? = nil

    public init() { }

    public func WithDataDirectory(path string?) LaunchConfigurationBuilder {
        dataDirectory = NormalizeOptional(path)
        return this
    }

    public func AddConfigSource(path string) LaunchConfigurationBuilder {
        ArgumentException.ThrowIfNullOrWhiteSpace(path, "path")
        configSources.Add(path)
        return this
    }

    public func WithConfigSources(paths IEnumerable[string]?) LaunchConfigurationBuilder {
        configSources.Clear()
        if let items = paths {
            for item in items {
                ArgumentException.ThrowIfNullOrWhiteSpace(item, "paths")
                configSources.Add(item)
            }
        }
        return this
    }

    public func WithSecretStore(store SecretStoreKind) LaunchConfigurationBuilder {
        secretStore = store
        return this
    }

    public func WithSecretStoreKey(key SecretStoreKeySource?) LaunchConfigurationBuilder {
        secretStoreKey = key
        return this
    }

    public func WithSecretStoreNewKey(key SecretStoreKeySource?) LaunchConfigurationBuilder {
        secretStoreNewKey = key
        return this
    }

    public func WithSessionDefaultsPath(path string?) LaunchConfigurationBuilder {
        sessionDefaultsPath = NormalizeOptional(path)
        return this
    }

    public func WithProxyMode(mode ProxyMode) LaunchConfigurationBuilder {
        proxyMode = mode
        return this
    }

    public func WithLogLevel(level RuntimeLogLevel) LaunchConfigurationBuilder {
        logLevel = level
        return this
    }

    public func WithLogDirectory(path string?) LaunchConfigurationBuilder {
        logDirectory = NormalizeOptional(path)
        return this
    }

    public func WithSessionIdleTimeoutSeconds(seconds int32?) LaunchConfigurationBuilder {
        if let value = seconds {
            if value < 0 {
                throw ArgumentOutOfRangeException("seconds", "Session idle timeout must be non-negative.")
            }
            sessionIdleTimeoutSeconds = if value == 0 { nil } else { value }
        } else {
            sessionIdleTimeoutSeconds = nil
        }
        return this
    }

    public func WithKeepOwnerlessSessionsSeconds(seconds int32) LaunchConfigurationBuilder {
        if seconds < 0 {
            throw ArgumentOutOfRangeException("seconds", "Ownerless session retention must be non-negative.")
        }
        keepOwnerlessSessionsSeconds = seconds
        return this
    }

    public func WithOffline(enabled bool) LaunchConfigurationBuilder {
        offline = enabled
        return this
    }

    public func AddOfflineAllowedHost(host string) LaunchConfigurationBuilder {
        ArgumentException.ThrowIfNullOrWhiteSpace(host, "host")
        offlineAllowedHosts.Add(host)
        return this
    }

    public func WithOfflineAllowedHosts(hosts IEnumerable[string]?) LaunchConfigurationBuilder {
        offlineAllowedHosts.Clear()
        if let items = hosts {
            for item in items {
                ArgumentException.ThrowIfNullOrWhiteSpace(item, "hosts")
                offlineAllowedHosts.Add(item)
            }
        }
        return this
    }

    public func WithAutomationsEnabled(enabled bool) LaunchConfigurationBuilder {
        automationsEnabled = enabled
        return this
    }

    public func WithReplayRecordingPath(path string?) LaunchConfigurationBuilder {
        replayRecordingPath = NormalizeOptional(path)
        return this
    }

    public func WithReplayMode(mode ReplayMode) LaunchConfigurationBuilder {
        replayMode = mode
        return this
    }

    public func AddPluginDirectory(path string) LaunchConfigurationBuilder {
        ArgumentException.ThrowIfNullOrWhiteSpace(path, "path")
        pluginDirectories.Add(path)
        return this
    }

    public func WithPluginDirectories(paths IEnumerable[string]?) LaunchConfigurationBuilder {
        pluginDirectories.Clear()
        if let items = paths {
            for item in items {
                ArgumentException.ThrowIfNullOrWhiteSpace(item, "paths")
                pluginDirectories.Add(item)
            }
        }
        return this
    }

    public func AddAdditionalMcpConfig(value string) LaunchConfigurationBuilder {
        ArgumentException.ThrowIfNullOrWhiteSpace(value, "value")
        additionalMcpConfigs.Add(value)
        return this
    }

    public func WithAdditionalMcpConfigs(values IEnumerable[string]?) LaunchConfigurationBuilder {
        additionalMcpConfigs.Clear()
        if let items = values {
            for item in items {
                ArgumentException.ThrowIfNullOrWhiteSpace(item, "values")
                additionalMcpConfigs.Add(item)
            }
        }
        return this
    }

    public func AddAdditionalDirectory(path string) LaunchConfigurationBuilder {
        ArgumentException.ThrowIfNullOrWhiteSpace(path, "path")
        additionalDirectories.Add(path)
        return this
    }

    public func WithAdditionalDirectories(paths IEnumerable[string]?) LaunchConfigurationBuilder {
        additionalDirectories.Clear()
        if let items = paths {
            for item in items {
                ArgumentException.ThrowIfNullOrWhiteSpace(item, "paths")
                additionalDirectories.Add(item)
            }
        }
        return this
    }

    public func WithFileLoggingEnabled(enabled bool) LaunchConfigurationBuilder {
        fileLoggingEnabled = enabled
        return this
    }

    public func WithDisableEagerPowerShellResolution(disabled bool) LaunchConfigurationBuilder {
        disableEagerPowerShellResolution = disabled
        return this
    }

    public func WithMemoryReleasePolicyEnabled(enabled bool) LaunchConfigurationBuilder {
        memoryReleasePolicyEnabled = enabled
        return this
    }

    public func WithBundledBinaryRoot(path string?) LaunchConfigurationBuilder {
        bundledBinaryRoot = NormalizeOptional(path)
        return this
    }

    public func Build() LaunchConfiguration {
        return LaunchConfiguration(
            dataDirectory,
            ImmutableArray.CreateRange(configSources),
            secretStore,
            secretStoreKey,
            secretStoreNewKey,
            sessionDefaultsPath,
            proxyMode,
            logLevel,
            logDirectory,
            sessionIdleTimeoutSeconds,
            keepOwnerlessSessionsSeconds,
            offline,
            ImmutableArray.CreateRange(offlineAllowedHosts),
            automationsEnabled,
            replayRecordingPath,
            replayMode,
            ImmutableArray.CreateRange(pluginDirectories),
            ImmutableArray.CreateRange(additionalMcpConfigs),
            ImmutableArray.CreateRange(additionalDirectories),
            fileLoggingEnabled,
            disableEagerPowerShellResolution,
            memoryReleasePolicyEnabled,
            bundledBinaryRoot
        )
    }

    private func NormalizeOptional(value string?) string? {
        if value == nil || string.IsNullOrWhiteSpace(value) {
            return nil
        }
        return value
    }
}
