package Galaxy.Base.Time

import System
import System.Globalization
import System.IO
import System.Net
import System.Net.Sockets
import System.Text
import System.Threading

internal shared class TestClockHookHost {
    public const IsCompiledIn bool = true

    public func CreateForProcess(hookValue string?) RuntimeClockScope {
        if hookValue == nil || string.IsNullOrWhiteSpace(hookValue) {
            return RuntimeClockScope(TimeProvider.System, false, nil)
        }
        let client = TestClockHookClient.Connect(hookValue)
        return RuntimeClockScope(client.Clock, true, client)
    }
}

internal class TestClockHookClient : IDisposable {
    private let tcp TcpClient
    private let reader StreamReader
    private let writer StreamWriter
    private let clock ManualTimeProvider
    private let worker Thread
    private var disposed int32 = 0

    public prop Clock ManualTimeProvider -> clock

    private init(tcp TcpClient, reader StreamReader, writer StreamWriter, clock ManualTimeProvider) {
        this.tcp = tcp
        this.reader = reader
        this.writer = writer
        this.clock = clock
        worker = Thread(() -> PumpLoop())
        worker.IsBackground = true
        worker.Name = "Galaxy.TestClockHookClient"
        worker.Start()
    }

    private func PumpLoop() {
        try {
            while Volatile.Read(in disposed) == 0 {
                let line = reader.ReadLine()
                if line == nil {
                    break
                }
                let text = line.Trim()
                if text.Length == 0 {
                    continue
                }
                if text == "CLOSE" {
                    break
                }
                if text.StartsWith("SET ", StringComparison.Ordinal) {
                    let ticksText = text.Substring(4)
                    if int64.TryParse(ticksText, NumberStyles.Integer, CultureInfo.InvariantCulture, out let targetTicks) {
                        if targetTicks > clock.GetUtcNow().UtcTicks {
                            clock.AdvanceToTicks(targetTicks)
                        }
                        writer.WriteLine("ACK ${clock.GetUtcNow().UtcTicks}")
                        writer.Flush()
                    }
                    continue
                }
                if text.StartsWith("ADVANCE ", StringComparison.Ordinal) {
                    let deltaText = text.Substring(8)
                    if int64.TryParse(deltaText, NumberStyles.Integer, CultureInfo.InvariantCulture, out let deltaTicks) {
                        clock.Advance(TimeSpan.FromTicks(deltaTicks))
                        writer.WriteLine("ACK ${clock.GetUtcNow().UtcTicks}")
                        writer.Flush()
                    }
                    continue
                }
            }
        } catch (IOException) {
        } catch (ObjectDisposedException) {
        } catch (SocketException) {
        } finally {
            try {
                reader.Dispose()
            } catch (Exception) { }
            try {
                writer.Dispose()
            } catch (Exception) { }
        }
    }

    public func Dispose() {
        if Interlocked.Exchange(ref disposed, 1) != 0 {
            return
        }
        // Only dispose the underlying TcpClient here to unblock PumpLoop;
        // PumpLoop's finally block solely owns disposing reader and writer (leaveOpen: true).
        try {
            tcp.Dispose()
        } catch (Exception) { }
    }

    shared {
        public func Connect(spec string) TestClockHookClient {
            let parts = spec.Split(';', 2)
            if parts.Length != 2 || string.IsNullOrWhiteSpace(parts[0]) || string.IsNullOrWhiteSpace(parts[1]) {
                throw FormatException("Invalid ${RuntimeClock.HookEnvironmentVariable} format; expected '<loopback>:<port>;<token>'.")
            }

            let endpointText = parts[0].Trim()
            let token = parts[1].Trim()
            let lastColon = endpointText.LastIndexOf(':')
            if lastColon <= 0 || lastColon >= endpointText.Length - 1 {
                throw FormatException("Invalid clock hook endpoint '$endpointText'.")
            }

            let hostText = endpointText.Substring(0, lastColon).Trim('[', ']')
            let portText = endpointText.Substring(lastColon + 1)
            if !IPAddress.TryParse(hostText, out let ip) || !IPAddress.IsLoopback(ip) {
                throw InvalidOperationException("Clock hook endpoint must be a loopback address, got '$hostText'.")
            }
            if !int32.TryParse(portText, NumberStyles.Integer, CultureInfo.InvariantCulture, out let port) || port <= 0 || port > 65535 {
                throw FormatException("Invalid clock hook port '$portText'.")
            }

            let tcp = TcpClient()
            var reader StreamReader? = nil
            var writer StreamWriter? = nil
            try {
                tcp.NoDelay = true
                tcp.Connect(ip, port)

                let stream = tcp.GetStream()
                let utf8 = UTF8Encoding(false)
                let localReader = StreamReader(stream, utf8, false, 1024, true)
                let localWriter = StreamWriter(stream, utf8, 1024, true)
                reader = localReader
                writer = localWriter
                localWriter.NewLine = "\n"

                localWriter.WriteLine("HELLO $token")
                localWriter.Flush()

                let initLine = localReader.ReadLine()
                if initLine == nil || !initLine.StartsWith("INIT ", StringComparison.Ordinal) {
                    throw InvalidOperationException("Clock hook handshake failed: unexpected response '${initLine ?? "<eof>"}'.")
                }
                let initTicksText = initLine.Substring(5).Trim()
                if !int64.TryParse(initTicksText, NumberStyles.Integer, CultureInfo.InvariantCulture, out let initTicks) {
                    throw FormatException("Clock hook handshake returned invalid ticks '$initTicksText'.")
                }

                let clock = ManualTimeProvider(DateTimeOffset(initTicks, TimeSpan.Zero))
                localWriter.WriteLine("READY")
                localWriter.Flush()

                return TestClockHookClient(tcp, localReader, localWriter, clock)
            } catch (Exception) {
                try {
                    reader?.Dispose()
                } catch (Exception) { }
                try {
                    writer?.Dispose()
                } catch (Exception) { }
                try {
                    tcp.Dispose()
                } catch (Exception) { }
                rethrow
            }
        }
    }
}
