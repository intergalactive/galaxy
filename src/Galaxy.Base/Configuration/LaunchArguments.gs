package Galaxy.Base.Configuration

import Galaxy.Base.Replay
import Galaxy.Base.Strings
import Galaxy.Base.Yaml
import System
import System.Collections.Generic
import System.Globalization
import System.IO
import System.Net
import System.Text

public data class LaunchDiagnostic(Id string, SlotName string? = nil, SlotValue string = "",
                                   AdditionalSlotName string? = nil, AdditionalSlotValue string = "") {
    public func Format(formatSlot Func[string, string]) string {
        if Id == "S01-010" {
            return InterfaceStrings.Format(Id, []StringSlot{StringSlot("root", formatSlot(SlotValue)),
                StringSlot("platform", BundledSearchBinaries.Platform), StringSlot("arch", BundledSearchBinaries.ArchitectureName)})
        }
        if let name = SlotName {
            let first = StringSlot(name, formatSlot(SlotValue))
            if let additional = AdditionalSlotName {
                return InterfaceStrings.Format(Id, []StringSlot{first, StringSlot(additional, formatSlot(AdditionalSlotValue))})
            }
            return InterfaceStrings.Format(Id, []StringSlot{first})
        }
        return InterfaceStrings.Format(Id)
    }

    shared {
        public func Escape(value string) string {
            let text = StringBuilder(value.Length)
            for var i = 0; i < value.Length; i++ {
                let c = value[i]
                switch c {
                    case '\\': text.Append("\\\\")
                    case '"': text.Append("\\\"")
                    case '\n': text.Append("\\n")
                    case '\r': text.Append("\\r")
                    case '\t': text.Append("\\t")
                    default: {
                        let code = int32(c)
                        if char.IsHighSurrogate(c) && i + 1 < value.Length && char.IsLowSurrogate(value[i + 1]) {
                            text.Append(c).Append(value[i + 1])
                            i += 1
                            continue
                        }
                        if char.IsSurrogate(c) || code <= 0x1F || (code >= 0x7F && code <= 0x9F) ||
                            code == 0x2028 || code == 0x2029 {
                            text.Append("\\u").Append(code.ToString("X4", CultureInfo.InvariantCulture))
                        } else {
                            text.Append(c)
                        }
                    }
                }
            }
            return text.ToString()
        }
    }
}

public shared class LaunchArguments {
    internal const NoEagerPowerShellResolution string = "--no-eager-powershell-resolution"

    public func TakesValue(flag string) bool ->
        flag is "--data-dir" or "--config-source" or "--secret-store" or "--secret-store-key" or "--secret-store-new-key" or "--proxy-mode" or
            "--log-level" or "--log-dir" or "--offline-allow-host" or "--model-family" or "--containment-helper" or "--replay" or
            "--replay-mode" or "--session-idle-timeout" or "--bundled-binary-root"

    public func ReadValue(args IReadOnlyList[string], ref index int32, equalsAt int32, flag string) string? {
        var value string
        if equalsAt >= 0 {
            value = args[index].Substring(equalsAt + 1)
        } else {
            if index + 1 == args.Count { return nil }
            value = args[index + 1]
            if value.Length > 1 && value[0] == '-' { return nil }
            index++
        }
        return if value.Length == 0 && flag != "--log-dir" && flag != "--containment-helper" { nil } else { value }
    }

    public func Parse(args IReadOnlyList[string]) (LaunchConfiguration?, LaunchDiagnostic?, RuntimeLogLevel?) {
        let configs = List[string]()
        let allowedHosts = List[string]()
        var dataDir string? = nil
        var malformedDataDir string? = nil
        var secretStore string? = nil
        var secretStoreKey string? = nil
        var secretStoreNewKey string? = nil
        var proxyMode string? = nil
        var logLevel string? = nil
        var logDir string? = nil
        var modelFamily string? = nil
        var containmentHelper string? = nil
        var bundledBinaryRoot string? = nil
        var replayFile string? = nil
        var replayMode string? = nil
        var idleTimeout TimeSpan? = nil
        var ignoredIdleTimeout string? = nil
        var offline = false
        var disablePowerShellPrewarm = false

        for var i = 0; i < args.Count; i++ {
            let token = args[i]
            if token == "--offline" {
                offline = true
                continue
            }
            if token == NoEagerPowerShellResolution {
                disablePowerShellPrewarm = true
                continue
            }
            let equalsAt = token.IndexOf('=')
            let flag = if equalsAt < 0 { token } else { token.Substring(0, equalsAt) }
            if !TakesValue(flag) { continue }
            guard let value = ReadValue(args, ref i, equalsAt, flag) else {
                return (nil, LaunchDiagnostic("S01-003", "flag", flag), nil)
            }
            if flag == "--session-idle-timeout" {
                // An unusable value is ignored, so the last valid value wins.
                if let seconds = ParseIdleTimeoutSeconds(value) {
                    idleTimeout = TimeSpan.FromSeconds(double(seconds))
                } else {
                    ignoredIdleTimeout = value
                }
                continue
            }
            switch flag {
                case "--data-dir": {
                    dataDir = value
                    if malformedDataDir == nil && value.IndexOf('\0') >= 0 { malformedDataDir = value }
                }
                case "--config-source": configs.Add(value)
                case "--secret-store": secretStore = value
                case "--secret-store-key": secretStoreKey = value
                case "--secret-store-new-key": secretStoreNewKey = value
                case "--proxy-mode": proxyMode = value
                case "--log-level": logLevel = value
                case "--log-dir": logDir = value
                case "--model-family": modelFamily = value
                case "--containment-helper": containmentHelper = value
                case "--bundled-binary-root": bundledBinaryRoot = value
                case "--replay": replayFile = value
                case "--replay-mode": replayMode = value
                case "--offline-allow-host": allowedHosts.Add(value)
            }
        }

        if dataDir == nil { return (nil, LaunchDiagnostic("S01-034"), nil) }
        if !Path.IsPathFullyQualified(dataDir) { return (nil, LaunchDiagnostic("S01-035"), nil) }
        if let malformed = malformedDataDir { return (nil, LaunchDiagnostic("S01-036", "dir", malformed), nil) }
        var absoluteData string
        try {
            absoluteData = Path.GetFullPath(dataDir)
        } catch (ArgumentException) {
            return (nil, LaunchDiagnostic("S01-036", "dir", dataDir), nil)
        } catch (IOException) {
            return (nil, LaunchDiagnostic("S01-036", "dir", dataDir), nil)
        }
        let status = LaunchDirectory.Check(absoluteData)
        if status == LaunchDirectoryStatus.Missing { return (nil, LaunchDiagnostic("S01-036", "dir", dataDir), nil) }
        if status == LaunchDirectoryStatus.Unsafe { return (nil, LaunchDiagnostic("S01-037", "dir", dataDir), nil) }
        for source in configs {
            if !Path.IsPathFullyQualified(source) { return (nil, LaunchDiagnostic("S01-038"), nil) }
            if source.IndexOf('\0') >= 0 || !Directory.Exists(source) {
                return (nil, LaunchDiagnostic("S01-039", "dir", source), nil)
            }
        }
        let store SecretStoreKind? = switch secretStore {
            case nil or "memory": SecretStoreKind.Memory
            case "file": SecretStoreKind.File
            case "encrypted-file": SecretStoreKind.EncryptedFile
            case "os-keychain": SecretStoreKind.OsKeychain
            default: nil
        }
        if store == nil {
            return (nil, LaunchDiagnostic("S01-040", "value", secretStore!!), nil)
        }
        if let key = secretStoreKey {
            if !ValidSecretStoreKey(store.Value, key) {
                return (nil, LaunchDiagnostic("S01-065", "flag", "--secret-store-key", "value", key), nil)
            }
        }
        if let key = secretStoreNewKey {
            if !ValidSecretStoreKey(store.Value, key) {
                return (nil, LaunchDiagnostic("S01-065", "flag", "--secret-store-new-key", "value", key), nil)
            }
        }
        if let unavailable = UnavailableSecretStore(store.Value, absoluteData) { return (nil, unavailable, nil) }
        if proxyMode != nil && proxyMode != "environment" {
            return (nil, LaunchDiagnostic("S01-047", "value", proxyMode), nil)
        }
        for i in 0 ... allowedHosts.Count {
            let original = allowedHosts[i]
            let host = if offline { NormalizeHost(original) } else { nil }
            if host == nil { return (nil, LaunchDiagnostic("S01-062", "value", original), nil) }
            allowedHosts[i] = host
        }
        let (mode, index, replayFailure) = ValidateReplay(replayFile, replayMode, offline)
        if replayFailure != nil { return (nil, replayFailure, nil) }
        let level = RuntimeLogLevels.Parse(logLevel)
        if logLevel != nil && (level == nil || logLevel == "default") {
            return (nil, LaunchDiagnostic("S01-074", "value", logLevel), nil)
        }
        if !string.IsNullOrEmpty(logDir) && !Path.IsPathFullyQualified(logDir) {
            return (nil, LaunchDiagnostic("S01-075"), nil)
        }
        if containmentHelper != nil && !Path.IsPathFullyQualified(containmentHelper) {
            return (nil, LaunchDiagnostic("S01-076"), nil)
        }
        if let root = bundledBinaryRoot {
            if !Path.IsPathFullyQualified(root) { return (nil, LaunchDiagnostic("S01-007"), nil) }
            if !BundledSearchBinaries.IsValid(root) { return (nil, LaunchDiagnostic("S01-010", "root", root), nil) }
        }
        if mode != ReplayMode.Replay {
            return (nil, LaunchDiagnostic("S01-002", "argument", "--replay-mode=" + replayMode!!), nil)
        }
        let launch = LaunchConfiguration(absoluteData, configs, secretStore: store.Value, replayRecordingPath: replayFile,
            replayMode: mode, logLevel: level, logDirectory: logDir, sessionIdleTimeout: idleTimeout, offline: offline,
            offlineAllowedHosts: allowedHosts)
        launch.ReplayIndex = index
        launch.IgnoredSessionIdleTimeout = ignoredIdleTimeout
        launch.ModelFamily = modelFamily
        launch.ContainmentHelperPath = containmentHelper
        launch.DisablePowerShellPrewarm = disablePowerShellPrewarm
        launch.BundledBinaryRoot = bundledBinaryRoot
        launch.Parsed = true
        return (launch, nil, level)
    }

    // Whole seconds only; 0 disables the sweep.
    internal func ParseIdleTimeoutSeconds(value string) int32? {
        if !int32.TryParse(value, NumberStyles.None, CultureInfo.InvariantCulture, out let seconds) {
            return nil
        }
        return seconds
    }

    private func ValidateReplay(path string?, value string?, offline bool) (ReplayMode, RecordingIndex?, LaunchDiagnostic?) {
        if path == nil {
            return (ReplayMode.Replay, nil, if value != nil { LaunchDiagnostic("S01-070") } else { nil })
        }
        if !Path.IsPathFullyQualified(path) { return (ReplayMode.Replay, nil, LaunchDiagnostic("S01-066")) }
        let mode ReplayMode? = switch value {
            case nil or "replay": ReplayMode.Replay
            case "record": ReplayMode.Record
            case "rerecord": ReplayMode.Rerecord
            default: nil
        }
        guard let selected = mode else { return (ReplayMode.Replay, nil, LaunchDiagnostic("S01-071", "value", value!!)) }
        if path.Contains('\0') {
            return (selected, nil, LaunchDiagnostic("S01-069", "path", path, "reason", "file path contains NUL"))
        }
        if selected != ReplayMode.Replay {
            let directory = Path.GetDirectoryName(path) ?? ""
            if !Directory.Exists(directory) {
                return (selected, nil, LaunchDiagnostic("S01-068", "dir", directory))
            }
        }
        var index RecordingIndex? = nil
        if selected != ReplayMode.Rerecord {
            try {
                index = RecordingReader.Read(path)
            } catch (error Exception) when (error is IOException or UnauthorizedAccessException or ArgumentException or
                                             InvalidDataException or YamlParseException) {
                return (selected, nil, LaunchDiagnostic("S01-069", "path", path, "reason", error.Message))
            }
            if selected == ReplayMode.Replay && index == nil {
                return (selected, nil, LaunchDiagnostic("S01-067", "path", path))
            }
        }
        if selected != ReplayMode.Replay && offline {
            return (selected, nil, LaunchDiagnostic("S01-072", "mode", value!!))
        }
        return (selected, index, nil)
    }

    private func ValidSecretStoreKey(store SecretStoreKind, value string) bool {
        if store != SecretStoreKind.EncryptedFile { return false }
        if value == "dpapi" { return OperatingSystem.IsWindows() }
        if value.StartsWith("fd:", StringComparison.Ordinal) {
            return !OperatingSystem.IsWindows() &&
                int32.TryParse(value.AsSpan(3), NumberStyles.None, CultureInfo.InvariantCulture, out let _)
        }
        return value.StartsWith("file:", StringComparison.Ordinal) && value.IndexOf('\0') < 0 &&
            Path.IsPathFullyQualified(value.AsSpan(5))
    }

    internal func UnavailableSecretStore(store SecretStoreKind, dataDirectory string) LaunchDiagnostic? {
        let reason = "this build has no backend for the selected secret store"
        return switch store {
            case SecretStoreKind.Memory: nil
            case SecretStoreKind.OsKeychain: LaunchDiagnostic("S01-041", "reason", reason)
            case SecretStoreKind.EncryptedFile: LaunchDiagnostic("S01-064", "data-dir", dataDirectory, "reason", reason)
            case SecretStoreKind.File: LaunchDiagnostic("S01-026", "error", "the file secret store is unavailable: $reason")
            default: throw ArgumentOutOfRangeException(nameof(store))
        }
    }

    private func NormalizeHost(value string) string? {
        if value.Contains('%') { return nil }
        for c in value {
            if char.IsWhiteSpace(c) || char.IsControl(c) { return nil }
        }
        if value.StartsWith("[", StringComparison.Ordinal) {
            let close = value.IndexOf(']')
            if close <= 1 || Uri.CheckHostName(value.Substring(1, close - 1)) != UriHostNameType.IPv6 { return nil }
            let host = IPAddress.Parse(value.Substring(1, close - 1)).ToString()
            return if close == value.Length - 1 { "[$host]" } else { WithPort("[$host]", value, close + 1) }
        }
        if Uri.CheckHostName(value) == UriHostNameType.IPv6 { return IPAddress.Parse(value).ToString() }
        let separator = value.IndexOf(':')
        let host = if separator < 0 { value } else { value.Substring(0, separator) }
        var normalized string
        if Uri.CheckHostName(host) == UriHostNameType.IPv4 {
            normalized = IPAddress.Parse(host).ToString()
        } else {
            try {
                normalized = IdnMapping{UseStd3AsciiRules: true}.GetAscii(host).ToLowerInvariant()
                if Uri.CheckHostName(normalized) != UriHostNameType.Dns { return nil }
            } catch (ArgumentException) {
                return nil
            }
        }
        return if separator < 0 { normalized } else { WithPort(normalized, value, separator) }
    }

    private func WithPort(host string, value string, separator int32) string? {
        if value[separator] != ':' ||
            !uint16.TryParse(value.Substring(separator + 1), NumberStyles.None, CultureInfo.InvariantCulture, out let port) {
            return nil
        }
        return "$host:${port.ToString(CultureInfo.InvariantCulture)}"
    }
}
