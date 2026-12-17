package Galaxy.Sdk

import System
import System.Collections.Generic
import System.IO

internal class ClientConfiguration {
    internal prop Options GalaxyClientOptions { get; }
    internal prop Connection RuntimeConnection { get; }
    internal prop ExternalAddress RuntimeAddress? { get; }

    private init(options GalaxyClientOptions, connection RuntimeConnection, externalAddress RuntimeAddress?) {
        Options = options
        Connection = connection
        ExternalAddress = externalAddress
    }

    shared {
        internal func Validate(options GalaxyClientOptions?) ClientConfiguration {
            guard let source = options else {
                throw GalaxyClientOptionsException([]string{"GalaxyClientOptions must be supplied."})
            }

            let connection = source.Connection ?? RuntimeConnection.ForStdio()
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
                Connection: connection,
                WorkingDirectory: source.WorkingDirectory,
                Env: OptionCollections.CopyEnv(source.Env),
                ApplicationName: source.ApplicationName,
                ApplicationVersion: source.ApplicationVersion,
                IntegrationName: source.IntegrationName,
                IntegrationVersion: source.IntegrationVersion
            }
            let problems = List[string]()
            ValidateLaunchOptions(snapshot, connection.OwnsRuntime, problems)
            ValidateConnection(connection, snapshot.Env != nil, problems)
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
            return ClientConfiguration(snapshot, connection, address)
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
            ValidateEnv(options.Env, "Env", problems)
        }

        private func ValidateConnection(connection RuntimeConnection, hasClientEnv bool, problems List[string]) {
            if connection.Framing != RuntimeFraming.ContentLength && connection.Framing != RuntimeFraming.Ndjson {
                problems.Add("Connection.Framing must be ContentLength or Ndjson.")
            }
            if let path = connection.Path {
                if !IsPath(path) {
                    problems.Add("Connection.Path must be a non-empty path without NUL characters.")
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
            if hasClientEnv && connection.Env != nil {
                problems.Add("Env and Connection.Env cannot both be set.")
            }
            ValidateEnv(connection.Env, "Connection.Env", problems)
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
            if key.Kind == SecretStoreKeyKind.FileDescriptor {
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

        private func ValidateEnv(env IReadOnlyDictionary[string, string]?, name string, problems List[string]) {
            guard let entries = env else { return }
            let keys = List[string](entries.Keys)
            keys.Sort(StringComparer.Ordinal)
            let seen = HashSet[string](StringComparer.OrdinalIgnoreCase)
            for key in keys {
                if key.Length == 0 || key.IndexOf('=') >= 0 || key.IndexOf('\0') >= 0 {
                    problems.Add("$name contains a key that is empty or contains '=' or NUL.")
                } else if Path.DirectorySeparatorChar == '\\' && !seen.Add(key) {
                    problems.Add("$name contains duplicate keys when compared case-insensitively on Windows.")
                }
                let value = entries[key]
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
            // A Windows drive-relative or root-relative path depends on the caller's cwd.
            if value.Length >= 3 && value[1] == ':' && IsSeparator(value[2]) {
                let drive = value[0]
                return (drive >= 'A' && drive <= 'Z') || (drive >= 'a' && drive <= 'z')
            }
            return value.Length >= 3 && IsSeparator(value[0]) && IsSeparator(value[1]) && !IsSeparator(value[2])
        }

        private func IsSeparator(value char) bool -> value == '\\' || value == '/'
    }
}
