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
                                  Port int32?, Host string)

internal shared class WrapperArguments {
    internal func Parse(args []string) (WrapperLaunch?, WrapperDiagnostic?) {
        let (plan, diagnostic, _) = ParseWithConfiguration(args)
        return (plan, diagnostic)
    }

    internal func ParseWithConfiguration(args []string) (WrapperLaunch?, WrapperDiagnostic?, LaunchConfiguration?) {
        let launch = List[string]()
        var transports = WrapperTransport.None
        var framingText string? = nil
        var schema string? = nil
        var workingDirectory string? = nil
        var port int32? = nil
        var host = "127.0.0.1"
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
                    launch.Add(flag)
                    continue
                }
            }
            if !TakesValue(flag) {
                return (nil, WrapperDiagnostic("S01-002", "argument", token), nil)
            }

            guard let value = LaunchArguments.ReadValue(args, ref i, equalsAt, flag) else {
                return (nil, WrapperDiagnostic("S01-003", "flag", flag), nil)
            }

            switch flag {
                case "--port": {
                    if int32.TryParse(value, NumberStyles.None, CultureInfo.InvariantCulture, out let parsed) && parsed <= 65535 {
                        port = parsed
                    } else { return (nil, WrapperDiagnostic("S01-004", "value", value), nil) }
                    transports = transports | WrapperTransport.Port
                    continue
                }
                case "--host": {
                    host = value
                    transports = transports | WrapperTransport.Host
                    continue
                }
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
                default: launch.Add(flag + "=" + value)
            }
        }

        if let conflict = FindTransportConflict(transports) { return (nil, WrapperDiagnostic(conflict), nil) }
        if schema != nil {
            if flagCount != 1 || (schema != "api" && schema != "session-events" && schema != "lifecycle-diagnostics" && schema != "bundle") {
                return (nil, WrapperDiagnostic("S01-061"), nil)
            }
            return (WrapperLaunch(FramingKind.ContentLength, nil, schema, "[]", nil, host), nil, nil)
        }

        var framing = FramingKind.ContentLength
        if let value = framingText {
            if !FramingSelector.TryParse(value, out framing) { return (nil, InvalidFraming(value), nil) }
        }

        let (parsed, failure, _) = LaunchArguments.Parse(launch)
        if failure != nil {
            return (nil, WrapperDiagnostic(failure.Id, failure.SlotName, failure.SlotValue), nil)
        }
        return (WrapperLaunch(framing, workingDirectory, nil, ToArgvJson(launch), port, host), nil, parsed)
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

    private func TakesValue(flag string) bool ->
        (flag != "--containment-helper" && LaunchArguments.TakesValue(flag)) ||
            flag is "--port" or "--host" or "--framing" or "--print-schema" or "-C" or "--session-idle-timeout"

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
