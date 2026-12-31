package Spike.S10.Tests

import System
import System.IO
import System.Net.Security
import System.Net.Sockets
import System.Security.Authentication
import System.Security.Cryptography
import System.Text
import System.Threading
import System.Threading.Tasks
import Xunit

// Unlike ClientWebSocket, this test peer can see a ping and deliberately not pong.
class WirePeer : IDisposable {
    private let tcp TcpClient
    public prop Tls SslStream

    public init(url Uri, protocols SslProtocols) {
        tcp = TcpClient(url.Host, url.Port)
        Tls = SslStream(tcp.GetStream(), false, (_, _, _, _) -> true)
        Authenticate(url, protocols, 5000, 0)
    }

    public init(url Uri, protocols SslProtocols, handshakeTimeoutMs int32, preHandshakeDelayMs int32) {
        tcp = TcpClient(url.Host, url.Port)
        Tls = SslStream(tcp.GetStream(), false, (_, _, _, _) -> true)
        Authenticate(url, protocols, handshakeTimeoutMs, preHandshakeDelayMs)
    }

    private func Authenticate(url Uri, protocols SslProtocols, handshakeTimeoutMs int32, preHandshakeDelayMs int32) {
        tcp.NoDelay = true
        Tls.ReadTimeout = 10000
        Tls.WriteTimeout = 10000
        try {
            if preHandshakeDelayMs > 0 {
                Thread.Sleep(preHandshakeDelayMs)
            }
            let options = SslClientAuthenticationOptions()
            options.TargetHost = url.Host
            options.EnabledSslProtocols = protocols
            using let deadline = CancellationTokenSource(handshakeTimeoutMs)
            Tls.AuthenticateAsClientAsync(options, deadline.Token).GetAwaiter().GetResult()
        } catch (Exception) {
            Dispose()
            rethrow
        }
    }

    public func Upgrade(headers string, protocol string, path string) string {
        let nonce = Convert.ToBase64String(RandomNumberGenerator.GetBytes(16))
        let request = "GET $path HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
            "Sec-WebSocket-Key: $nonce\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Protocol: $protocol\r\n$headers\r\n"
        let bytes = Encoding.ASCII.GetBytes(request)
        Tls.Write(bytes, 0, bytes.Length)
        let response = StringBuilder()
        while response.Length < 8192 {
            let b = Tls.ReadByte()
            Assert.True(b >= 0)
            let _ = response.Append(char(b))
            if b == 10 && response.ToString().EndsWith("\r\n\r\n", StringComparison.Ordinal) {
                return response.ToString()
            }
        }
        throw InvalidDataException("Oversized upgrade response")
    }

    public func Connect() {
        let response = Upgrade("", "galaxy.jsonrpc.v1", "/")
        Assert.StartsWith("HTTP/1.1 101 ", response, StringComparison.Ordinal)
        Assert.Contains("Sec-WebSocket-Protocol: galaxy.jsonrpc.v1\r\n", response, StringComparison.OrdinalIgnoreCase)
    }

    public func Send(opcode int32) {
        let frame = RandomNumberGenerator.GetBytes(6)
        frame[0] = uint8(0x80 | opcode)
        frame[1] = uint8(0x80)
        Tls.Write(frame, 0, frame.Length)
    }

    public func ExpectFrame(opcode int32) {
        Assert.Equal(0x80 | opcode, Tls.ReadByte())
        ReadShortPayload()
    }

    public func ExpectFrameSkippingPings(opcode int32) {
        for {
            let first = Tls.ReadByte()
            if first == 0x89 {
                ReadShortPayload()
                continue
            }
            Assert.Equal(0x80 | opcode, first)
            ReadShortPayload()
            return
        }
    }

    public func ExpectCloseAtIdleBoundary() {
        // The timer may have won the race, but a ping is legal only before Close.
        let first = Tls.ReadByte()
        if first == 0x89 {
            Assert.Equal(0, Tls.ReadByte())
            ExpectFrame(8)
        } else {
            Assert.Equal(0x88, first)
            ReadShortPayload()
        }
    }

    private func ReadShortPayload() {
        let length = Tls.ReadByte()
        Assert.InRange(length, 0, 125)
        let buffer = [125]uint8
        Tls.ReadExactly(buffer, 0, length)
    }

    public func ExpectQuiet() {
        Assert.False(tcp.Client.Poll(100000, SelectMode.SelectRead), "Unexpected data or EOF before deadline")
    }

    public async func ExpectNoBytesAfterCloseAsync() Task {
        using let deadline = CancellationTokenSource(Tls.ReadTimeout)
        let first = [1]uint8
        var count int32
        try {
            count = await Tls.ReadAsync(first, 0, first.Length, deadline.Token)
        } catch (IOException) {
            // After a complete WebSocket Close, TLS may report EOF as an I/O error.
            deadline.Token.ThrowIfCancellationRequested()
            return
        }
        Assert.Equal(0, count)
    }

    public func ExpectTransportClose() {
        try {
            Assert.Equal(-1, Tls.ReadByte())
        } catch (error IOException) {
            // Network.framework reports unclean EOF as a bare IOException on macOS.
            if OperatingSystem.IsMacOS() && error.InnerException == nil {
                return
            }
            if error.InnerException is SocketException socket {
                Assert.True(socket.SocketErrorCode == SocketError.ConnectionReset ||
                            socket.SocketErrorCode == SocketError.ConnectionAborted, error.Message)
            } else {
                rethrow
            }
        }
    }

    public func Dispose() {
        Tls.Dispose()
        tcp.Dispose()
    }
}
