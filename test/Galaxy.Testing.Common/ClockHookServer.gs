package Galaxy.Testing.Common

import Galaxy.Base.Time
import System
import System.Collections.Generic
import System.Globalization
import System.IO
import System.Net
import System.Net.Sockets
import System.Text
import System.Threading
import System.Threading.Tasks

public class ClockHookServer : IDisposable {
    private let clock ManualTimeProvider
    private let token string
    private let listener TcpListener
    private let gate object = Object()
    private let connectionGate object = Object()
    private let connections HashSet[TcpClient] = HashSet[TcpClient]()
    private let sessions List[ClientSession] = List[ClientSession]()
    private let connected TaskCompletionSource[bool] = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
    private let subscription IDisposable
    private let acceptThread Thread
    private var disposed int32 = 0

    public prop EndpointSpec string

    public init(clock ManualTimeProvider) {
        ArgumentNullException.ThrowIfNull(clock)
        this.clock = clock
        token = Guid.NewGuid().ToString("N")
        listener = TcpListener(IPAddress.Loopback, 0)
        listener.Start()

        let endpoint = cast[IPEndPoint](listener.LocalEndpoint)
        EndpointSpec = "127.0.0.1:${endpoint.Port};$token"

        subscription = clock.SubscribeAdvance((ticks int64) -> BroadcastAdvance(ticks))
        acceptThread = Thread(() -> AcceptLoop())
        acceptThread.IsBackground = true
        acceptThread.Name = "Galaxy.ClockHookServer"
        acceptThread.Start()
    }

    public func WaitForClientConnected(timeout TimeSpan) bool {
        return connected.Task.Wait(timeout) && connected.Task.Result
    }

    public func WaitForClientConnectedAsync() Task[bool] -> connected.Task

    private func AcceptLoop() {
        while Volatile.Read(in disposed) == 0 {
            try {
                let tcp = listener.AcceptTcpClient()
                lock connectionGate {
                    if Volatile.Read(in disposed) != 0 {
                        tcp.Dispose()
                        return
                    }
                    let _ = connections.Add(tcp)
                }
                HandleClientHandshake(tcp)
            } catch (SocketException) {
                if Volatile.Read(in disposed) != 0 {
                    break
                }
            } catch (ObjectDisposedException) {
                break
            }
        }
    }

    private func HandleClientHandshake(tcp TcpClient) {
        var registered = false
        try {
            tcp.NoDelay = true
            let stream = tcp.GetStream()
            let utf8 = UTF8Encoding(false)
            let reader = StreamReader(stream, utf8, false, 1024, true)
            let writer = StreamWriter(stream, utf8, 1024, true)
            writer.NewLine = "\n"

            let hello = reader.ReadLine()
            if hello == nil || !string.Equals(hello.Trim(), "HELLO $token", StringComparison.Ordinal) {
                return
            }

            lock gate {
                if Volatile.Read(in disposed) != 0 {
                    return
                }
                let initTicks = clock.GetUtcNow().UtcTicks
                let session = ClientSession(tcp, reader, writer, initTicks)
                writer.WriteLine("INIT $initTicks")
                writer.Flush()

                let ready = reader.ReadLine()
                if ready == nil || !string.Equals(ready.Trim(), "READY", StringComparison.Ordinal) {
                    return
                }
                sessions.Add(session)
                registered = true
                let _ = connected.TrySetResult(true)
            }
        } catch (IOException) {
        } catch (SocketException) {
        } catch (ObjectDisposedException) {
        } finally {
            if !registered { CloseConnection(tcp) }
        }
    }

    private func CloseConnection(tcp TcpClient) {
        lock connectionGate {
            let _ = connections.Remove(tcp)
        }
        tcp.Dispose()
    }

    private func BroadcastAdvance(notifiedTicks int64) {
        let nowTicks = clock.GetUtcNow().UtcTicks
        let effectiveTicks = if nowTicks > notifiedTicks { nowTicks } else { notifiedTicks }
        lock gate {
            var i = sessions.Count - 1
            while i >= 0 {
                let session = sessions[i]
                if !session.TrySetTicks(effectiveTicks) {
                    CloseConnection(session.Client)
                    session.Dispose()
                    sessions.RemoveAt(i)
                }
                i -= 1
            }
        }
    }

    public func Dispose() {
        if Interlocked.Exchange(ref disposed, 1) != 0 {
            return
        }
        subscription.Dispose()
        try {
            listener.Stop()
        } catch (Exception) { }
        // Close sockets before acquiring the session lock: READY or ACK may still be pending.
        lock connectionGate {
            for tcp in connections { tcp.Dispose() }
            connections.Clear()
        }
        let _ = connected.TrySetResult(false)
        lock gate {
            for session in sessions {
                session.Dispose()
            }
            sessions.Clear()
        }
    }

    private class ClientSession : IDisposable {
        private let tcp TcpClient
        private let reader StreamReader
        private let writer StreamWriter
        private var lastSentTicks int64
        internal prop Client TcpClient -> tcp

        public init(tcp TcpClient, reader StreamReader, writer StreamWriter, initialTicks int64) {
            this.tcp = tcp
            this.reader = reader
            this.writer = writer
            lastSentTicks = initialTicks
        }

        public func TrySetTicks(targetTicks int64) bool {
            if targetTicks <= lastSentTicks {
                return true
            }
            try {
                writer.WriteLine("SET ${targetTicks.ToString(CultureInfo.InvariantCulture)}")
                writer.Flush()
                let ack = reader.ReadLine()
                if ack != nil && ack.StartsWith("ACK ", StringComparison.Ordinal) {
                    lastSentTicks = targetTicks
                    return true
                }
                return false
            } catch (Exception) {
                return false
            }
        }

        public func Dispose() {
            try {
                tcp.Dispose()
            } catch (Exception) { }
            try {
                reader.Dispose()
            } catch (Exception) { }
            try {
                writer.Dispose()
            } catch (Exception) { }
        }
    }
}
