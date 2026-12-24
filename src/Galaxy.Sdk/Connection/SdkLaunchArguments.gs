package Galaxy.Sdk

import System
import System.Collections.Generic
import System.Globalization

internal shared class SdkLaunchArguments {
    internal func KeyDescriptor(configuration ClientConfiguration) int32? {
        let store = configuration.Options.SecretStore
        let key = store?.Key
        if store?.Kind == SecretStoreKind.EncryptedFile && key?.Kind == SecretStoreKeyKind.FileDescriptor {
            return key?.FileDescriptor
        }
        return nil
    }

    internal func Build(configuration ClientConfiguration) []string {
        let connection = configuration.Connection
        if !connection.OwnsRuntime {
            throw InvalidOperationException("Launch arguments require an owned connection.")
        }
        let options = configuration.Options
        let tokens = List[string]()
        if let extra = connection.Args { tokens.AddRange(extra) }
        if connection.Kind == RuntimeConnectionKind.Tcp {
            tokens.Add("--port")
            tokens.Add((connection.Port ?? 0).ToString(CultureInfo.InvariantCulture))
        } else { tokens.Add("--stdio") }
        tokens.Add("--framing")
        tokens.Add(connection.Framing == RuntimeFraming.Ndjson ? "ndjson" : "content-length")
        tokens.Add("--data-dir")
        tokens.Add(options.DataDirectory!!)
        if let sources = options.ConfigSources {
            for source in sources {
                tokens.Add("--config-source")
                tokens.Add(source)
            }
        }
        tokens.Add("--secret-store")
        tokens.Add(switch options.SecretStore?.Kind ?? SecretStoreKind.Memory {
            case SecretStoreKind.Memory: "memory"
            case SecretStoreKind.File: "file"
            case SecretStoreKind.OsKeychain: "os-keychain"
            case SecretStoreKind.EncryptedFile: "encrypted-file"
            default: throw InvalidOperationException("Invalid secret store.")
        })
        if let fd = KeyDescriptor(configuration) {
            tokens.Add("--secret-store-key")
            tokens.Add("fd:" + fd.ToString(CultureInfo.InvariantCulture))
        }
        if let mode = options.ProxyMode {
            tokens.Add("--proxy-mode")
            tokens.Add(mode == ProxyMode.Ambient ? "ambient" : "environment")
        }
        if let level = options.LogLevel {
            tokens.Add("--log-level")
            tokens.Add(switch level {
                case RuntimeLogLevel.None: "none"
                case RuntimeLogLevel.Error: "error"
                case RuntimeLogLevel.Warning: "warning"
                case RuntimeLogLevel.Info: "info"
                case RuntimeLogLevel.Debug: "debug"
                case RuntimeLogLevel.All: "all"
                default: throw InvalidOperationException("Invalid runtime log level.")
            })
        }
        if let seconds = options.SessionIdleTimeoutSeconds {
            if seconds > 0 {
                tokens.Add("--session-idle-timeout")
                tokens.Add(seconds.ToString(CultureInfo.InvariantCulture))
            }
        }
        if let replay = options.Testing?.Replay {
            tokens.Add("--replay")
            tokens.Add(replay.File!!)
            if let mode = replay.Mode {
                tokens.Add("--replay-mode")
                tokens.Add(switch mode {
                    case ReplayMode.Replay: "replay"
                    case ReplayMode.Record: "record"
                    case ReplayMode.Rerecord: "rerecord"
                    default: throw InvalidOperationException("Invalid replay mode.")
                })
            }
        }
        return tokens.ToArray()
    }
}
