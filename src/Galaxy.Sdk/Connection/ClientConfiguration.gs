package Galaxy.Sdk

import System
import System.Collections.Generic
import System.IO
import System.Linq
import System.Text

internal class ClientConfiguration {
    internal prop Options GalaxyClientOptions { get; }
    internal prop Connection RuntimeConnection { get; }
    internal prop ExternalAddress RuntimeAddress? { get; }
    internal prop BindHost string? { get; }

    private init(options GalaxyClientOptions, connection RuntimeConnection, externalAddress RuntimeAddress?, bindHost string?) {
        Options = options
        Connection = connection
        ExternalAddress = externalAddress
        BindHost = bindHost
    }

    shared {
        internal func Validate(options GalaxyClientOptions?) ClientConfiguration {
            guard let source = options else {
                throw GalaxyClientOptionsException([]string{"GalaxyClientOptions must be supplied."})
            }

            let connection = source.Connection ?? RuntimeConnection.ForStdio()
            let env = OptionCollections.SnapshotEnv(source.Env)
            let testing = source.Testing
            let replay = testing?.Replay
            let snapshot = GalaxyClientOptions{
                DataDirectory: source.DataDirectory,
                ConfigSources: OptionCollections.CopyList(source.ConfigSources),
                SecretStore: source.SecretStore,
                ProxyMode: source.ProxyMode,
                LogLevel: source.LogLevel,
                FileLogging: source.FileLogging,
                SessionIdleTimeoutSeconds: source.SessionIdleTimeoutSeconds,
                RuntimeMemoryLimitBytes: source.RuntimeMemoryLimitBytes,
                Experimental: source.Experimental,
                DefaultAvailableTools: OptionCollections.CopyList(source.DefaultAvailableTools),
                OnListModels: source.OnListModels,
                OnInstallationConfirmation: source.OnInstallationConfirmation,
                Testing: if testing == nil { nil } else {
                    GalaxyTestingOptions{Replay: if replay == nil { nil } else {
                        GalaxyReplayOptions{File: replay.File, Mode: replay.Mode}
                    }}
                },
                WorkingDirectory: source.WorkingDirectory,
                ApplicationName: source.ApplicationName,
                ApplicationVersion: source.ApplicationVersion,
                IntegrationName: source.IntegrationName,
                IntegrationVersion: source.IntegrationVersion
            }
            SdkSessionConfiguration.SnapshotProviderDefaults(source, snapshot)
            let problems = List[string]()
            ValidateLaunchOptions(snapshot, connection.OwnsRuntime, problems)
            ValidateTesting(snapshot.Testing, connection, problems)
            ValidateEnv(env, "Env", problems, OptionCollections.WindowsEnvironment)
            ValidateConnection(connection, env != nil, problems)
            let bindHost = connection.Kind == RuntimeConnectionKind.Tcp ? ReadBindHost(connection.Args, problems) : nil
            var address RuntimeAddress? = nil
            if connection.Kind == RuntimeConnectionKind.Uri {
                address = RuntimeAddress.Parse(connection.Url)
                if address == nil {
                    problems.Add("Connection.Url must be a TCP address: port, host:port, [ipv6]:port or http://host:port (port 1–65535).")
                }
            }
            if problems.Count != 0 {
                throw GalaxyClientOptionsException(problems)
            }
            let validatedConnection = connection.WithValidatedEnv()
            snapshot.Connection = validatedConnection
            snapshot.Env = OptionCollections.FreezeValidatedEnv(env, OptionCollections.WindowsEnvironment)
            return ClientConfiguration(snapshot, validatedConnection, address, bindHost)
        }

        private func ValidateTesting(testing GalaxyTestingOptions?, connection RuntimeConnection, problems List[string]) {
            if testing == nil { return }
            if !connection.OwnsRuntime { AddExternalConflict("Testing", problems) }
            if let replay = testing.Replay {
                let file = replay.File
                if !IsAbsolutePath(file) {
                    problems.Add("Testing.Replay.File is required and must be an absolute path.")
                } else {
                    try {
                        let _ = UTF8Encoding(false, true).GetByteCount(file!!)
                    } catch (EncoderFallbackException) {
                        problems.Add("Testing.Replay.File must be representable as UTF-8.")
                    }
                }
                if let mode = replay.Mode {
                    if mode is not (ReplayMode.Replay or ReplayMode.Record or ReplayMode.Rerecord) {
                        problems.Add("Testing.Replay.Mode must be Replay, Record or Rerecord.")
                    }
                }
            }
        }

        private func ReadBindHost(args IReadOnlyList[string]?, problems List[string]) string? {
            if args == nil { return nil }
            var host string? = nil
            for var index = 0; index < args.Count; index++ {
                let arg = args[index]
                if arg == nil { continue }
                var value string? = nil
                let flagIndex = index
                if arg == "--host" {
                    if index + 1 < args.Count {
                        let next = args[index + 1]
                        if next != nil && (next.Length <= 1 || next[0] != '-') {
                            index += 1
                            value = next
                        }
                    }
                } else if arg.StartsWith("--host=", StringComparison.Ordinal) {
                    value = arg.Substring("--host=".Length)
                } else { continue }
                if value == nil || value.Length == 0 {
                    problems.Add("Connection.Args[$flagIndex] is missing a value for --host.")
                } else { host = value }
            }
            return host
        }

        private func ValidateLaunchOptions(options GalaxyClientOptions, ownsRuntime bool, problems List[string]) {
            if !ownsRuntime && options.DataDirectory != nil {
                AddExternalConflict("DataDirectory", problems)
            } else if ownsRuntime && options.DataDirectory == nil {
                problems.Add("DataDirectory is required when the client launches the runtime.")
            }
            if let path = options.DataDirectory {
                if !IsAbsolutePath(path) {
                    problems.Add("DataDirectory must be an absolute path.")
                }
            }

            if let sources = options.ConfigSources {
                if !ownsRuntime {
                    AddExternalConflict("ConfigSources", problems)
                }
                for var index = 0; index < sources.Count; index++ {
                    if !IsAbsolutePath(sources[index]) {
                        problems.Add("ConfigSources[$index] must be an absolute path.")
                    }
                }
            }

            if let store = options.SecretStore {
                if !ownsRuntime {
                    AddExternalConflict("SecretStore", problems)
                }
                ValidateSecretStore(store, problems)
            }
            if let proxyMode = options.ProxyMode {
                if !ownsRuntime {
                    AddExternalConflict("ProxyMode", problems)
                }
                if proxyMode != ProxyMode.Environment && proxyMode != ProxyMode.Ambient {
                    problems.Add("ProxyMode must be Environment or Ambient.")
                }
            }
            if let level = options.LogLevel {
                if !ownsRuntime {
                    AddExternalConflict("LogLevel", problems)
                }
                if int32(level) < int32(RuntimeLogLevel.None) || int32(level) > int32(RuntimeLogLevel.All) {
                    problems.Add("LogLevel must be None, Error, Warning, Info, Debug or All.")
                }
            }
            if !ownsRuntime && options.FileLogging != nil {
                AddExternalConflict("FileLogging", problems)
            }
            if let idleTimeout = options.SessionIdleTimeoutSeconds {
                if !ownsRuntime {
                    AddExternalConflict("SessionIdleTimeoutSeconds", problems)
                }
                if idleTimeout < 0 {
                    problems.Add("SessionIdleTimeoutSeconds must be nonnegative (zero disables the timeout).")
                }
            }
            if let memoryLimit = options.RuntimeMemoryLimitBytes {
                if !ownsRuntime {
                    AddExternalConflict("RuntimeMemoryLimitBytes", problems)
                }
                if memoryLimit <= 0 {
                    problems.Add("RuntimeMemoryLimitBytes must be positive.")
                }
            }
            if let cwd = options.WorkingDirectory {
                if !IsPath(cwd) {
                    problems.Add("WorkingDirectory must be a non-empty path without NUL characters.")
                }
            }
        }

        private func ValidateConnection(connection RuntimeConnection, hasClientEnv bool, problems List[string]) {
            if connection.Framing != RuntimeFraming.ContentLength && connection.Framing != RuntimeFraming.Ndjson {
                problems.Add("Connection.Framing must be ContentLength or Ndjson.")
            }
            if let path = connection.Path {
                if !IsPath(path) {
                    problems.Add("Connection.Path must be a non-empty path without NUL characters.")
                } else if !IsAbsolutePath(path) {
                    problems.Add("Connection.Path must be an absolute path.")
                }
            }
            if let args = connection.Args {
                for var index = 0; index < args.Count; index++ {
                    let arg = args[index]
                    if arg == nil || arg.IndexOf('\0') >= 0 {
                        problems.Add("Connection.Args[$index] must be a string without NUL characters.")
                    }
                }
            }
            if hasClientEnv && connection.EnvEntries != nil {
                problems.Add("Env and Connection.Env cannot both be set.")
            }
            ValidateEnv(connection.EnvEntries, "Connection.Env", problems, OptionCollections.WindowsEnvironment)
            if let port = connection.Port {
                if port < 0 || port > 65535 {
                    problems.Add("Connection.Port must be between 0 and 65535 (zero requests an ephemeral port).")
                }
            }
            if let token = connection.ConnectionToken {
                if (connection.Kind == RuntimeConnectionKind.Tcp && token.Length == 0) || token.IndexOf('\0') >= 0 {
                    problems.Add("Connection.ConnectionToken cannot be empty for an owned TCP runtime or contain NUL characters.")
                }
            }
        }

        private func ValidateSecretStore(store SecretStore, problems List[string]) {
            switch store.Kind {
                case SecretStoreKind.EncryptedFile {
                    if let key = store.Key {
                        ValidateSecretKey(key, problems)
                    } else {
                        problems.Add("SecretStore.Key is required for EncryptedFile.")
                    }
                }
                case SecretStoreKind.Memory or SecretStoreKind.File or SecretStoreKind.OsKeychain {
                    if store.Key != nil {
                        problems.Add("SecretStore.Key may only be set for EncryptedFile.")
                    }
                }
                default {
                    problems.Add("SecretStore.Kind must be Memory, File, OsKeychain or EncryptedFile.")
                }
            }
        }

        private func ValidateSecretKey(key SecretStoreKey, problems List[string]) {
            let windows = Path.DirectorySeparatorChar == '\\'
            if key.Kind == SecretStoreKeyKind.Dpapi && !windows {
                problems.Add("SecretStore.Key.Kind Dpapi is supported only on Windows.")
            }
            if key.Kind == SecretStoreKeyKind.FileDescriptor {
                if windows {
                    problems.Add("SecretStore.Key.Kind FileDescriptor is not supported on Windows.")
                }
                if (key.FileDescriptor ?? -1) < 0 {
                    problems.Add("SecretStore.Key.FileDescriptor must be a nonnegative descriptor.")
                }
            } else if key.FileDescriptor != nil {
                problems.Add("SecretStore.Key.FileDescriptor may only be set for a FileDescriptor key.")
            }
            if key.Kind == SecretStoreKeyKind.File {
                if !IsAbsolutePath(key.File) {
                    problems.Add("SecretStore.Key.File must be an absolute path.")
                }
            } else if key.File != nil {
                problems.Add("SecretStore.Key.File may only be set for a File key.")
            }
            if key.Kind != SecretStoreKeyKind.Dpapi && key.Kind != SecretStoreKeyKind.FileDescriptor &&
                key.Kind != SecretStoreKeyKind.File {
                problems.Add("SecretStore.Key.Kind must be Dpapi, FileDescriptor or File.")
            }
        }

        internal func ValidateEnv(env EnvironmentEntries?, name string, problems List[string], windows bool) {
            guard let entries = env else { return }
            let seen = HashSet[string](OptionCollections.EnvKeyComparer(windows))
            for entry in entries.OrderBy(item -> item.Key, StringComparer.Ordinal) {
                let key = entry.Key
                if key == nil || key.Length == 0 || key.IndexOf('=') >= 0 || key.IndexOf('\0') >= 0 {
                    problems.Add("$name contains a key that is null, empty, or contains '=' or NUL.")
                }
                if key != nil {
                    if windows && !OptionCollections.IsAsciiEnvKey(key) {
                        problems.Add("$name contains a non-ASCII key; Windows environment keys must be ASCII.")
                    } else if !seen.Add(key) {
                        problems.Add(windows
                            ? "$name contains duplicate keys under ASCII case-insensitive comparison on Windows."
                            : "$name contains duplicate keys.")
                    }
                }
                let value = entry.Value
                if value == nil || value.IndexOf('\0') >= 0 {
                    problems.Add("$name contains a value that is null or contains NUL.")
                }
            }
        }

        private func AddExternalConflict(name string, problems List[string]) {
            problems.Add("$name cannot be set when attaching to an external runtime.")
        }

        private func IsPath(path string?) bool {
            guard let value = path else { return false }
            return !string.IsNullOrWhiteSpace(value) && value.IndexOf('\0') < 0
        }

        private func IsAbsolutePath(path string?) bool {
            if !IsPath(path) {
                return false
            }
            let value = path!!
            if Path.DirectorySeparatorChar == '/' {
                return value[0] == '/'
            }
            return WindowsPath.HasAbsoluteRoot(value)
        }
    }
}
