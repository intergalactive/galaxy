package Galaxy.Base.Configuration

import Galaxy.Base.Replay
import System
import System.Collections.Generic
import System.Collections.Immutable

public enum SecretStoreKind { Memory, File, EncryptedFile, OsKeychain }
public enum SecretStoreKeyKind { Dpapi, FileDescriptor, File }
public enum ProxyMode { Environment, Ambient }
public enum RuntimeLogLevel { Info, None, Error, Warn, Debug, Trace }
public enum ReplayMode { Replay, Record, Rerecord }
public enum LaunchFraming { ContentLength, Ndjson, WebSocket }

public sealed class SecretStoreKeySource {
    public let Kind SecretStoreKeyKind
    public let Descriptor int32?
    public let Path string?

    private init(kind SecretStoreKeyKind, descriptor int32?, path string?) {
        Kind = kind
        Descriptor = descriptor
        Path = path
    }

    shared {
        public func Dpapi() SecretStoreKeySource -> SecretStoreKeySource(SecretStoreKeyKind.Dpapi, nil, nil)

        public func FromDescriptor(descriptor int32) SecretStoreKeySource {
            ArgumentOutOfRangeException.ThrowIfNegative(descriptor)
            return SecretStoreKeySource(SecretStoreKeyKind.FileDescriptor, descriptor, nil)
        }

        public func FromFile(path string) SecretStoreKeySource {
            if !System.IO.Path.IsPathFullyQualified(path) {
                throw ArgumentException("The secret-store key path must be absolute.", nameof(path))
            }
            return SecretStoreKeySource(SecretStoreKeyKind.File, nil, path)
        }
    }
}

public sealed class LaunchConfiguration {
    public let DataDirectory string?
    public let ConfigSources ImmutableArray[string]
    public let SecretStore SecretStoreKind
    public let SecretStoreKey SecretStoreKeySource?
    public let SecretStoreNewKey SecretStoreKeySource?
    public let SessionDefaultsPath string?
    public let ProxyMode ProxyMode
    public let LogLevel RuntimeLogLevel
    internal let ExplicitLogLevel RuntimeLogLevel?
    public let LogDirectory string?
    public let SessionIdleTimeout TimeSpan?
    public let ReplayRecordingPath string?
    public let ReplayMode ReplayMode
    public let KeepOwnerlessSessions TimeSpan
    public let Offline bool
    public let OfflineAllowedHosts ImmutableArray[string]
    public let AutomationsEnabled bool
    public let PluginDirectories ImmutableArray[string]
    public let AdditionalMcpConfigs ImmutableArray[string]
    public let AdditionalDirectories ImmutableArray[string]
    public let FileLoggingEnabled bool
    public let Framing LaunchFraming
    internal prop ModelFamily string?
    internal prop ReplayIndex RecordingIndex?
    internal prop Parsed bool
    internal prop ContainmentHelperPath string?
    internal prop DisablePowerShellPrewarm bool
    internal prop BundledBinaryRoot string?
    // The last unusable --session-idle-timeout value; startup logs a warning for it.
    internal prop IgnoredSessionIdleTimeout string?
    internal prop StartupEnvironmentOverlay IReadOnlyDictionary[string, string?]?

    public init(dataDirectory string? = nil, configSources IEnumerable[string]? = nil,
                secretStore SecretStoreKind = SecretStoreKind.Memory, secretStoreKey SecretStoreKeySource? = nil,
                secretStoreNewKey SecretStoreKeySource? = nil, sessionDefaultsPath string? = nil,
                proxyMode ProxyMode = ProxyMode.Environment, logLevel RuntimeLogLevel? = nil,
                logDirectory string? = nil, sessionIdleTimeout TimeSpan? = nil,
                replayRecordingPath string? = nil, replayMode ReplayMode = ReplayMode.Replay,
                keepOwnerlessSessions TimeSpan? = nil, offline bool = false,
                offlineAllowedHosts IEnumerable[string]? = nil, automationsEnabled bool = false,
                pluginDirectories IEnumerable[string]? = nil, additionalMcpConfigs IEnumerable[string]? = nil,
                additionalDirectories IEnumerable[string]? = nil, fileLoggingEnabled bool = false,
                framing LaunchFraming = LaunchFraming.ContentLength) {
        DataDirectory = dataDirectory
        ConfigSources = Copy(configSources)
        SecretStore = secretStore
        SecretStoreKey = secretStoreKey
        SecretStoreNewKey = secretStoreNewKey
        SessionDefaultsPath = sessionDefaultsPath
        ProxyMode = proxyMode
        LogLevel = logLevel ?? RuntimeLogLevel.Info
        ExplicitLogLevel = logLevel
        LogDirectory = if string.IsNullOrEmpty(logDirectory) { nil } else { logDirectory }
        SessionIdleTimeout = if sessionIdleTimeout == TimeSpan.Zero { nil } else { sessionIdleTimeout }
        ReplayRecordingPath = replayRecordingPath
        ReplayMode = replayMode
        KeepOwnerlessSessions = keepOwnerlessSessions ?? TimeSpan.Zero
        Offline = offline
        OfflineAllowedHosts = Copy(offlineAllowedHosts)
        AutomationsEnabled = automationsEnabled
        PluginDirectories = Copy(pluginDirectories)
        AdditionalMcpConfigs = Copy(additionalMcpConfigs)
        AdditionalDirectories = Copy(additionalDirectories)
        FileLoggingEnabled = fileLoggingEnabled
        Framing = framing
    }

    shared {
        private func Copy(values IEnumerable[string]?) ImmutableArray[string] {
            return if values == nil { ImmutableArray[string].Empty } else { ImmutableArray.CreateRange(values) }
        }
    }
}
