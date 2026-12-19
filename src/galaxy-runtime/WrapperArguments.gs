package Galaxy.Runtime.Host

import Galaxy.Base.Configuration
import Galaxy.Base.Protocol
import System
import System.Collections.Generic
import System.Globalization
import System.IO
import System.Text
import System.Text.Json

@assembly: System.Runtime.CompilerServices.InternalsVisibleTo("Galaxy.Base.Tests")

@Flags
internal enum WrapperTransport {
    None = 0, Stdio = 1, Port = 2, Host = 4, Socket = 8, WebSocket = 16, Acp = 32, Framing = 64, Daemon = 128
}

internal data class WrapperLaunch(Framing FramingKind, WorkingDirectory string?, Schema string?, ArgvJson string,
    DataDirectory string? = nil, LogDirectory string? = nil, LogLevel RuntimeLogLevel? = nil)

internal shared class WrapperArguments {
    internal func Parse(args []string) (WrapperLaunch?, WrapperDiagnostic?) {
        let launch = List[string]()
        let configs = List[string]()
        let allowedHosts = List[string]()
        var transports = WrapperTransport.None
        var framingText string? = nil
        var schema string? = nil
        var workingDirectory string? = nil
        var dataDir string? = nil
        var malformedDataDir string? = nil
        var secretStore string? = nil
        var proxyMode string? = nil
        var logLevel string? = nil
        var logDir string? = nil
        var offline = false
        var flagCount = 0

        for var i = 0; i < args.Length; i++ {
            let token = args[i]
            let equalsAt = token.IndexOf('=')
            let flag = if equalsAt < 0 { token } else { token.Substring(0, equalsAt) }
            flagCount++
            if equalsAt < 0 {
                if flag == "--stdio" {
                    transports = transports | WrapperTransport.Stdio
                    continue
                }
                if flag == "--offline" {
                    offline = true
                    launch.Add(flag)
                    continue
                }
            }
            if !TakesValue(flag) {
                return (nil, WrapperDiagnostic("S01-002", "argument", token))
            }

            var value string
            if equalsAt >= 0 {
                value = token.Substring(equalsAt + 1)
            } else {
                if i + 1 == args.Length || LooksLikeFlag(args[i + 1]) {
                    return (nil, WrapperDiagnostic("S01-003", "flag", flag))
                }
                i++
                value = args[i]
            }
            if value.Length == 0 && flag != "--log-dir" {
                return (nil, WrapperDiagnostic("S01-003", "flag", flag))
            }

            switch flag {
                case "--framing": {
                    framingText = value
                    transports = transports | WrapperTransport.Framing
                    continue
                }
                case "--print-schema": {
                    schema = value
                    continue
                }
                case "-C": {
                    workingDirectory = value
                    continue
                }
                case "--data-dir": {
                    dataDir = value
                    if malformedDataDir == nil && value.IndexOf('\0') >= 0 { malformedDataDir = value }
                }
                case "--config-source": configs.Add(value)
                case "--secret-store": secretStore = value
                case "--proxy-mode": proxyMode = value
                case "--log-level": logLevel = value
                case "--log-dir": logDir = if value.Length == 0 { nil } else { value }
            }
            if flag == "--offline-allow-host" { allowedHosts.Add(value) }
            launch.Add(flag + "=" + value)
        }

        if let conflict = FindTransportConflict(transports) { return (nil, WrapperDiagnostic(conflict)) }
        if schema != nil {
            if flagCount != 1 || (schema != "api" && schema != "session-events" && schema != "lifecycle-diagnostics" && schema != "bundle") {
                return (nil, WrapperDiagnostic("S01-061"))
            }
            return (WrapperLaunch(FramingKind.ContentLength, nil, schema, "[]"), nil)
        }

        var framing = FramingKind.ContentLength
        if let value = framingText {
            if !FramingSelector.TryParse(value, out framing) { return (nil, InvalidFraming(value)) }
        }

        if dataDir == nil { return (nil, WrapperDiagnostic("S01-034")) }
        if !Path.IsPathFullyQualified(dataDir) { return (nil, WrapperDiagnostic("S01-035")) }
        if let malformed = malformedDataDir {
            return (nil, WrapperDiagnostic("S01-036", "dir", malformed))
        }
        let directory = LaunchDirectory.Check(dataDir)
        if directory == LaunchDirectoryStatus.Missing { return (nil, WrapperDiagnostic("S01-036", "dir", dataDir)) }
        if directory == LaunchDirectoryStatus.Unsafe { return (nil, WrapperDiagnostic("S01-037", "dir", dataDir)) }
        for source in configs {
            if !Path.IsPathFullyQualified(source) { return (nil, WrapperDiagnostic("S01-038")) }
            if source.IndexOf('\0') >= 0 || !Directory.Exists(source) {
                return (nil, WrapperDiagnostic("S01-039", "dir", source))
            }
        }
        if secretStore != nil && secretStore != "memory" {
            return (nil, WrapperDiagnostic("S01-040", "value", secretStore))
        }
        if proxyMode != nil && proxyMode != "environment" && proxyMode != "ambient" {
            return (nil, WrapperDiagnostic("S01-047", "value", proxyMode))
        }
        for host in allowedHosts {
            if !offline || !IsHostWithOptionalPort(host) {
                return (nil, WrapperDiagnostic("S01-062", "value", host))
            }
        }
        let level = RuntimeLogLevels.Parse(logLevel)
        if logLevel != nil && (level == nil || logLevel == "default") {
            return (nil, InvalidLogLevel(logLevel))
        }
        return (WrapperLaunch(framing, workingDirectory, nil, ToArgvJson(launch), dataDir, logDir, level), nil)
    }

    internal func InvalidFraming(value string) WrapperDiagnostic -> WrapperDiagnostic("S01-056", "value", value)

    internal func InvalidLogLevel(value string) WrapperDiagnostic -> WrapperDiagnostic("S01-074", "value", value)

    internal func FindTransportConflict(options WrapperTransport) string? {
        let stdio = Has(options, WrapperTransport.Stdio)
        let port = Has(options, WrapperTransport.Port)
        let host = Has(options, WrapperTransport.Host)
        let socket = Has(options, WrapperTransport.Socket)
        let ws = Has(options, WrapperTransport.WebSocket)
        let acp = Has(options, WrapperTransport.Acp)
        let framing = Has(options, WrapperTransport.Framing)
        let daemon = Has(options, WrapperTransport.Daemon)
        if stdio && port { return "S01-005" }
        if socket && (stdio || port) { return "S01-033" }
        if host && !port && !ws { return "S01-006" }
        if acp && (port || host) { return "S01-048" }
        if ws && (stdio || port || socket || acp || daemon || framing) { return "S01-050" }
        if framing && (acp || ws) { return "S01-057" }
        if daemon && (stdio || port || ws || acp) { return "S01-058" }
        return nil
    }

    private func Has(options WrapperTransport, flag WrapperTransport) bool -> (options & flag) != WrapperTransport.None

    private func LooksLikeFlag(value string) bool -> value.Length > 1 && value[0] == '-'

    private func TakesValue(flag string) bool {
        return switch flag {
            case "--framing", "--print-schema", "-C", "--data-dir", "--config-source", "--secret-store",
                "--proxy-mode", "--log-level", "--log-dir", "--session-idle-timeout", "--offline-allow-host": true
            default: false
        }
    }

    private func IsHostWithOptionalPort(value string) bool {
        if value.Contains('%') { return false }
        for var i = 0; i < value.Length; i++ {
            if char.IsWhiteSpace(value[i]) || char.IsControl(value[i]) { return false }
        }
        if value.StartsWith("[", StringComparison.Ordinal) {
            let close = value.IndexOf(']')
            if close <= 1 || Uri.CheckHostName(value.Substring(1, close - 1)) != UriHostNameType.IPv6 { return false }
            return close == value.Length - 1 || (value[close + 1] == ':' && IsPort(value.Substring(close + 2)))
        }
        if Uri.CheckHostName(value) == UriHostNameType.IPv6 { return true }
        let separator = value.IndexOf(':')
        let host = if separator < 0 { value } else { value.Substring(0, separator) }
        return (separator < 0 || IsPort(value.Substring(separator + 1))) && IsDnsOrIPv4(host)
    }

    private func IsDnsOrIPv4(host string) bool {
        if Uri.CheckHostName(host) == UriHostNameType.IPv4 { return true }
        try {
            let idn = IdnMapping{UseStd3AsciiRules: true}
            return Uri.CheckHostName(idn.GetAscii(host)) == UriHostNameType.Dns
        } catch (ArgumentException) {
            return false
        }
    }

    private func IsPort(value string) bool -> uint16.TryParse(value, NumberStyles.None, CultureInfo.InvariantCulture, out _)

    private func ToArgvJson(args List[string]) string {
        using let stream = MemoryStream()
        using let writer = Utf8JsonWriter(stream)
        writer.WriteStartArray()
        for arg in args { writer.WriteStringValue(arg) }
        writer.WriteEndArray()
        writer.Flush()
        return Encoding.UTF8.GetString(stream.ToArray())
    }
}
