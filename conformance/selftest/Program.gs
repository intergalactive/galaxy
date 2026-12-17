package Galaxy.Conformance.SelfTest

import System
import System.Collections.Concurrent
import System.Collections.Generic
import System.ComponentModel
import System.Diagnostics
import System.Globalization
import System.IO
import System.Text
import System.Text.Json
import System.Threading
import System.Threading.Tasks

// Suite-only raw JSON-RPC client driver for wire-tier conformance self-tests.
// Isolated under conformance/selftest/ and never counted as an SDK driver.
func Main(args []string) int32 {
    if args.Length != 2 || args[0] != "--conformance-protocol" || args[1] != "1" {
        Console.Error.WriteLine("Usage: galaxy-conformance-selftest-driver --conformance-protocol 1")
        return 2
    }
    Console.InputEncoding = UTF8Encoding(false, true)
    Console.OutputEncoding = UTF8Encoding(false)
    let driver = SelfTestDriver()
    return driver.RunAsync().GetAwaiter().GetResult()
}

internal class PendingCall {
    internal let StepId string
    internal let RpcId int64
    internal let Completion TaskCompletionSource[JsonElement] = TaskCompletionSource[JsonElement](TaskCreationOptions.RunContinuationsAsynchronously)

    internal init(stepId string, rpcId int64) {
        StepId = stepId
        RpcId = rpcId
    }
}

internal class PeerConnection {
    internal let Process Process
    internal let WriteGate SemaphoreSlim = SemaphoreSlim(1, 1)
    internal let StderrDrain Task
    internal var FramesReceived int32 = 0

    internal init(process Process, stderrDrain Task) {
        Process = process
        StderrDrain = stderrDrain
    }
}

internal class SelfTestDriver {
    private const MaxDepth int32 = 1100
    private const MaxHeaderBytes int32 = 65536
    private const MaxTotalRespawns int32 = 10
    private const MaxConsecutiveZeroFrameExits int32 = 3

    private let stdoutGate Object = Object()
    private let stateGate Object = Object()
    private let pendingByRpcId ConcurrentDictionary[int64, PendingCall] = ConcurrentDictionary[int64, PendingCall]()
    private let pendingByStepId ConcurrentDictionary[string, PendingCall] = ConcurrentDictionary[string, PendingCall]()
    private let backgroundSteps List[Task] = List[Task]()

    private var peerPath string? = nil
    private var peerArgs List[string] = List[string]()
    private var current PeerConnection? = nil
    private var readySignal TaskCompletionSource[bool] = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
    private var stopping bool = false
    private var started bool = false
    private var nextRpcId int64 = 0
    private var totalRespawns int32 = 0
    private var consecutiveZeroFrameExits int32 = 0

    internal async func RunAsync() Task[int32] {
        try {
            while let line = await Console.In.ReadLineAsync() {
                if string.IsNullOrWhiteSpace(line) {
                    continue
                }
                let step = JsonElement.Parse(line, JsonDocumentOptions{MaxDepth: MaxDepth, AllowDuplicateProperties: false})
                let stepId = step.GetProperty("id").GetString()!!
                let op = step.GetProperty("op").GetString()!!
                let isAsync = step.TryGetProperty("async", out let asyncEl) && asyncEl.GetBoolean()
                let args = step.GetProperty("args")

                if op == "rpc" && isAsync {
                    let task = ExecuteRpcStepAsync(stepId, args)
                    backgroundSteps.Add(task)
                } else {
                    await ExecuteStepAsync(stepId, op, args)
                }
            }
            if backgroundSteps.Count > 0 {
                try {
                    await Task.WhenAll(backgroundSteps).WaitAsync(TimeSpan.FromSeconds(5))
                } catch (Exception) {
                }
            }
            await ShutdownPeerAsync()
            return 0
        } catch (e Exception) {
            Console.Error.WriteLine("selftest-driver: ${e.Message}")
            await ShutdownPeerAsync()
            return 1
        }
    }

    private async func ExecuteStepAsync(stepId string, op string, args JsonElement) Task {
        switch op {
            case "client.new" {
                HandleClientNew(stepId, args)
            }
            case "client.start" {
                HandleClientStart(stepId)
            }
            case "rpc" {
                await ExecuteRpcStepAsync(stepId, args)
            }
            case "cancel" {
                await HandleCancelAsync(stepId, args)
            }
            case "client.stop" {
                await HandleClientStopAsync(stepId)
            }
            default {
                EmitError(stepId, "other", nil, "unsupported selftest op '$op'", nil)
            }
        }
    }

    private func HandleClientNew(stepId string, args JsonElement) {
        if !args.TryGetProperty("connection", out let conn) || conn.ValueKind != JsonValueKind.Object ||
           !conn.TryGetProperty("path", out let pathEl) || pathEl.ValueKind != JsonValueKind.String ||
           string.IsNullOrWhiteSpace(pathEl.GetString()) {
            EmitError(stepId, "optionsError", nil, "connection.path is required", List[string]{"connection.path is required"})
            return
        }
        peerPath = pathEl.GetString()!!
        peerArgs = List[string]()
        if conn.TryGetProperty("args", out let argsEl) && argsEl.ValueKind == JsonValueKind.Array {
            for item in argsEl.EnumerateArray() {
                if item.ValueKind == JsonValueKind.String {
                    peerArgs.Add(item.GetString()!!)
                }
            }
        }
        EmitResult(stepId, JsonElement.Parse("null"))
    }

    private func HandleClientStart(stepId string) {
        guard let path = peerPath else {
            EmitError(stepId, "startupFailed", nil, "client.new must run before client.start", nil)
            return
        }
        try {
            lock stateGate {
                stopping = false
                started = true
                totalRespawns = 0
                consecutiveZeroFrameExits = 0
                readySignal = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
            }
            SpawnPeer()
            EmitResult(stepId, JsonElement.Parse("null"))
        } catch (e Exception) {
            EmitError(stepId, "startupFailed", nil, e.Message, nil)
        }
    }

    private async func ExecuteRpcStepAsync(stepId string, args JsonElement) Task {
        let method = args.GetProperty("method").GetString()!!
        let parameters = args.GetProperty("params")
        let conn = await GetActiveConnectionAsync()
        if conn == nil {
            EmitError(stepId, "recoveryFailed", nil, "peer connection is not available", nil)
            return
        }
        let rpcId = Interlocked.Increment(ref nextRpcId)
        let pending = PendingCall(stepId, rpcId)
        let _ = pendingByRpcId.TryAdd(rpcId, pending)
        let _ = pendingByStepId.TryAdd(stepId, pending)

        try {
            let request = BuildRequestFrame(rpcId, method, parameters)
            await WriteFrameAsync(conn, request)
            let response = await pending.Completion.Task
            if response.TryGetProperty("result", out let resultEl) {
                EmitResult(stepId, resultEl)
            } else if response.TryGetProperty("error", out let errorEl) {
                let code = errorEl.GetProperty("code").GetInt32()
                let message = errorEl.GetProperty("message").GetString()!!
                let kind = if code == -32800 { "cancelled" } else { "rpcError" }
                EmitError(stepId, kind, code, message, nil)
            } else {
                EmitError(stepId, "other", nil, "malformed JSON-RPC response", nil)
            }
        } catch (e IOException) {
            EmitError(stepId, "runtimeRestarted", nil, e.Message, nil)
        } catch (e Exception) {
            EmitError(stepId, "runtimeRestarted", nil, e.Message, nil)
        } finally {
            let _ = pendingByRpcId.TryRemove(rpcId, out _)
            let _ = pendingByStepId.TryRemove(stepId, out _)
        }
    }

    private async func HandleCancelAsync(stepId string, args JsonElement) Task {
        let targetStep = args.GetProperty("step").GetString()!!
        if !pendingByStepId.TryGetValue(targetStep, out let pending) {
            EmitError(stepId, "other", nil, "no pending rpc step '$targetStep'", nil)
            return
        }
        let conn = await GetActiveConnectionAsync()
        if conn == nil {
            EmitError(stepId, "runtimeRestarted", nil, "peer connection is not available", nil)
            return
        }
        try {
            let cancelFrame = BuildCancelFrame(pending.RpcId)
            await WriteFrameAsync(conn, cancelFrame)
            EmitResult(stepId, JsonElement.Parse("null"))
        } catch (e Exception) {
            EmitError(stepId, "runtimeRestarted", nil, e.Message, nil)
        }
    }

    private async func HandleClientStopAsync(stepId string) Task {
        await ShutdownPeerAsync()
        EmitResult(stepId, JsonElement.Parse("[]"))
    }

    private func SpawnPeer() {
        let path = peerPath!!
        let start = ProcessStartInfo{
            FileName: path,
            UseShellExecute: false,
            CreateNoWindow: true,
            RedirectStandardInput: true,
            RedirectStandardOutput: true,
            RedirectStandardError: true
        }
        for arg in peerArgs {
            start.ArgumentList.Add(arg)
        }
        let process = Process.Start(start) ?? throw IOException("failed to start peer '$path'")
        let stderrDrain = process.StandardError.BaseStream.CopyToAsync(Stream.Null)
        let connection = PeerConnection(process, stderrDrain)
        lock stateGate {
            current = connection
            let _ = readySignal.TrySetResult(true)
        }
        let _ = Task.Run(() -> PumpPeerAsync(connection))
    }

    private async func GetActiveConnectionAsync() Task[PeerConnection?] {
        var conn PeerConnection? = nil
        var waitTask Task[bool]? = nil
        lock stateGate {
            if stopping || !started {
                return nil
            }
            conn = current
            if conn == nil {
                waitTask = readySignal.Task
            }
        }
        if conn != nil {
            return conn
        }
        if let wt = waitTask {
            let ready = await wt
            if !ready {
                return nil
            }
            lock stateGate {
                return current
            }
        }
        return nil
    }

    private async func PumpPeerAsync(connection PeerConnection) Task {
        let reader = FrameReader(connection.Process.StandardOutput.BaseStream, MaxDepth, MaxHeaderBytes)
        try {
            while true {
                let frame = await reader.ReadFrameAsync(CancellationToken.None)
                if frame.ValueKind == JsonValueKind.Undefined {
                    break
                }
                connection.FramesReceived++
                await DispatchInboundFrameAsync(connection, frame)
            }
        } catch (Exception) {
        }

        // Wait briefly for process exit so we capture its exit code cleanly before respawning.
        var exitCode int32 = -1
        try {
            await connection.Process.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(5))
            await connection.StderrDrain.WaitAsync(TimeSpan.FromSeconds(2))
            exitCode = connection.Process.ExitCode
        } catch (Exception) {
        }

        // Fail any in-flight RPC calls on the lost connection.
        for kv in pendingByRpcId.ToArray() {
            if pendingByRpcId.TryRemove(kv.Key, out let call) {
                let _ = call.Completion.TrySetException(IOException("peer exited with code $exitCode"))
            }
        }

        var shouldRespawn = false
        var attempt int32 = 0
        lock stateGate {
            if current == connection {
                current = nil
            }
            if !stopping && started {
                if connection.FramesReceived == 0 {
                    consecutiveZeroFrameExits++
                } else {
                    consecutiveZeroFrameExits = 0
                }
                if totalRespawns < MaxTotalRespawns && consecutiveZeroFrameExits <= MaxConsecutiveZeroFrameExits {
                    totalRespawns++
                    attempt = totalRespawns
                    readySignal = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
                    shouldRespawn = true
                } else {
                    let _ = readySignal.TrySetResult(false)
                }
            } else {
                let _ = readySignal.TrySetResult(false)
            }
        }

        DisposeProcess(connection.Process)

        if shouldRespawn {
            try {
                SpawnPeer()
                EmitRecovery("restarted", exitCode, attempt)
            } catch (Exception) {
                lock stateGate {
                    let _ = readySignal.TrySetResult(false)
                }
            }
        }
    }

    private async func DispatchInboundFrameAsync(connection PeerConnection, frame JsonElement) Task {
        let hasMethod = frame.TryGetProperty("method", out let methodEl) && methodEl.ValueKind == JsonValueKind.String
        let hasId = frame.TryGetProperty("id", out let idEl)

        if !hasMethod && hasId && idEl.ValueKind == JsonValueKind.Number && idEl.TryGetInt64(out let rpcId) {
            if pendingByRpcId.TryRemove(rpcId, out let call) {
                let _ = call.Completion.TrySetResult(frame.Clone())
            }
            return
        }

        if hasMethod {
            let method = methodEl.GetString()!!
            let parameters = if frame.TryGetProperty("params", out let p) { p } else { JsonElement.Parse("{}") }
            if hasId {
                EmitCallback(method, parameters)
                let errorReply = BuildErrorReplyFrame(idEl, -32601, "Unhandled method $method")
                try {
                    await WriteFrameAsync(connection, errorReply)
                } catch (Exception) {
                }
                return
            }
            if method == "session.event" && parameters.ValueKind == JsonValueKind.Object &&
               parameters.TryGetProperty("sessionId", out let sidEl) && sidEl.ValueKind == JsonValueKind.String {
                let eventObj = if parameters.TryGetProperty("event", out let evEl) && evEl.ValueKind == JsonValueKind.Object { evEl } else { parameters }
                EmitEvent(sidEl.GetString()!!, eventObj)
            } else if method == "session.lifecycle" && parameters.ValueKind == JsonValueKind.Object &&
                      parameters.TryGetProperty("type", out let typeEl) && typeEl.ValueKind == JsonValueKind.String &&
                      parameters.TryGetProperty("sessionId", out let lsidEl) && lsidEl.ValueKind == JsonValueKind.String {
                EmitLifecycle(typeEl.GetString()!!, lsidEl.GetString()!!)
            } else {
                EmitCallback(method, parameters)
            }
        }
    }

    private async func ShutdownPeerAsync() Task {
        var conn PeerConnection? = nil
        lock stateGate {
            stopping = true
            conn = current
            current = nil
            let _ = readySignal.TrySetResult(false)
        }
        if let active = conn {
            try {
                active.Process.StandardInput.Close()
            } catch (Exception) {
            }
            try {
                await active.Process.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(5))
            } catch (Exception) {
            }
            DisposeProcess(active.Process)
        }
    }

    private func DisposeProcess(process Process) {
        try {
            if !process.HasExited {
                process.Kill(true)
                let _ = process.WaitForExit(1000)
            }
        } catch (InvalidOperationException) {
        } catch (Win32Exception) {
        } finally {
            process.Dispose()
        }
    }

    private async func WriteFrameAsync(connection PeerConnection, body []uint8) Task {
        let header = Encoding.ASCII.GetBytes("Content-Length: ${body.Length.ToString(CultureInfo.InvariantCulture)}\r\n\r\n")
        await connection.WriteGate.WaitAsync()
        try {
            let stream = connection.Process.StandardInput.BaseStream
            await stream.WriteAsync(header, 0, header.Length)
            await stream.WriteAsync(body, 0, body.Length)
            await stream.FlushAsync()
        } finally {
            let _ = connection.WriteGate.Release()
        }
    }

    private func BuildRequestFrame(id int64, method string, parameters JsonElement) []uint8 {
        using let ms = MemoryStream()
        using let writer = Utf8JsonWriter(ms, JsonWriterOptions{MaxDepth: MaxDepth})
        writer.WriteStartObject()
        writer.WriteString("jsonrpc", "2.0")
        writer.WriteNumber("id", id)
        writer.WriteString("method", method)
        writer.WritePropertyName("params")
        parameters.WriteTo(writer)
        writer.WriteEndObject()
        writer.Flush()
        return ms.ToArray()
    }

    private func BuildCancelFrame(id int64) []uint8 {
        using let ms = MemoryStream()
        using let writer = Utf8JsonWriter(ms, JsonWriterOptions{MaxDepth: MaxDepth})
        writer.WriteStartObject()
        writer.WriteString("jsonrpc", "2.0")
        writer.WriteString("method", "$$/cancelRequest")
        writer.WriteStartObject("params")
        writer.WriteNumber("id", id)
        writer.WriteEndObject()
        writer.WriteEndObject()
        writer.Flush()
        return ms.ToArray()
    }

    private func BuildErrorReplyFrame(id JsonElement, code int32, message string) []uint8 {
        using let ms = MemoryStream()
        using let writer = Utf8JsonWriter(ms, JsonWriterOptions{MaxDepth: MaxDepth})
        writer.WriteStartObject()
        writer.WriteString("jsonrpc", "2.0")
        writer.WritePropertyName("id")
        id.WriteTo(writer)
        writer.WriteStartObject("error")
        writer.WriteNumber("code", code)
        writer.WriteString("message", message)
        writer.WriteEndObject()
        writer.WriteEndObject()
        writer.Flush()
        return ms.ToArray()
    }

    private func EmitResult(stepId string, value JsonElement) {
        using let ms = MemoryStream()
        using let writer = Utf8JsonWriter(ms, JsonWriterOptions{MaxDepth: MaxDepth})
        writer.WriteStartObject()
        writer.WriteString("kind", "result")
        writer.WriteString("step", stepId)
        writer.WritePropertyName("value")
        value.WriteTo(writer)
        writer.WriteEndObject()
        writer.Flush()
        WriteObservationLine(ms.ToArray())
    }

    private func EmitError(stepId string, errorKind string, code int32?, message string, problems List[string]?) {
        using let ms = MemoryStream()
        using let writer = Utf8JsonWriter(ms, JsonWriterOptions{MaxDepth: MaxDepth})
        writer.WriteStartObject()
        writer.WriteString("kind", "error")
        writer.WriteString("step", stepId)
        writer.WriteString("errorKind", errorKind)
        if let c = code {
            writer.WriteNumber("code", c)
        }
        writer.WriteString("message", message)
        if let probs = problems {
            writer.WriteStartArray("problems")
            for p in probs {
                writer.WriteStringValue(p)
            }
            writer.WriteEndArray()
        }
        writer.WriteEndObject()
        writer.Flush()
        WriteObservationLine(ms.ToArray())
    }

    private func EmitRecovery(recoveryType string, exitCode int32, attempt int32) {
        using let ms = MemoryStream()
        using let writer = Utf8JsonWriter(ms, JsonWriterOptions{MaxDepth: MaxDepth})
        writer.WriteStartObject()
        writer.WriteString("kind", "recovery")
        writer.WriteString("type", recoveryType)
        writer.WriteStartObject("payload")
        writer.WriteNumber("exitCode", exitCode)
        writer.WriteNumber("attempt", attempt)
        writer.WriteEndObject()
        writer.WriteEndObject()
        writer.Flush()
        WriteObservationLine(ms.ToArray())
    }

    private func EmitEvent(sessionId string, eventObj JsonElement) {
        using let ms = MemoryStream()
        using let writer = Utf8JsonWriter(ms, JsonWriterOptions{MaxDepth: MaxDepth})
        writer.WriteStartObject()
        writer.WriteString("kind", "event")
        writer.WriteString("session", sessionId)
        writer.WritePropertyName("event")
        eventObj.WriteTo(writer)
        writer.WriteEndObject()
        writer.Flush()
        WriteObservationLine(ms.ToArray())
    }

    private func EmitLifecycle(eventType string, sessionId string) {
        using let ms = MemoryStream()
        using let writer = Utf8JsonWriter(ms, JsonWriterOptions{MaxDepth: MaxDepth})
        writer.WriteStartObject()
        writer.WriteString("kind", "lifecycle")
        writer.WriteString("type", eventType)
        writer.WriteString("sessionId", sessionId)
        writer.WriteEndObject()
        writer.Flush()
        WriteObservationLine(ms.ToArray())
    }

    private func EmitCallback(name string, args JsonElement) {
        using let ms = MemoryStream()
        using let writer = Utf8JsonWriter(ms, JsonWriterOptions{MaxDepth: MaxDepth})
        writer.WriteStartObject()
        writer.WriteString("kind", "callback")
        writer.WriteString("name", name)
        writer.WritePropertyName("args")
        args.WriteTo(writer)
        writer.WriteEndObject()
        writer.Flush()
        WriteObservationLine(ms.ToArray())
    }

    private func WriteObservationLine(utf8Bytes []uint8) {
        let line = Encoding.UTF8.GetString(utf8Bytes)
        lock stdoutGate {
            Console.Out.Write(line)
            Console.Out.Write('\n')
            Console.Out.Flush()
        }
    }
}

// Independent raw Content-Length frame reader for the suite self-test client.
internal class FrameReader {
    private let stream Stream
    private let maxDepth int32
    private let maxHeaderBytes int32
    private let buffer []uint8 = [8192]uint8
    private var offset int32 = 0
    private var count int32 = 0

    internal init(stream Stream, maxDepth int32, maxHeaderBytes int32) {
        this.stream = stream
        this.maxDepth = maxDepth
        this.maxHeaderBytes = maxHeaderBytes
    }

    internal async func ReadFrameAsync(token CancellationToken) Task[JsonElement] {
        using let headerStream = MemoryStream()
        var state = 0
        while true {
            let b = await ReadByteAsync(token)
            if b < 0 {
                if headerStream.Length == 0 {
                    return JsonElement()
                }
                throw InvalidDataException("unexpected EOF in header")
            }
            if headerStream.Length >= maxHeaderBytes {
                throw InvalidDataException("header block too large")
            }
            let value = uint8(b)
            headerStream.WriteByte(value)
            if state == 0 && value == 13 {
                state = 1
            } else if state == 1 && value == 10 {
                state = 2
            } else if state == 2 && value == 13 {
                state = 3
            } else if state == 3 && value == 10 {
                break
            } else if value == 13 {
                state = 1
            } else {
                state = 0
            }
        }
        let headerBytes = headerStream.ToArray()
        let headerText = Encoding.ASCII.GetString(headerBytes, 0, headerBytes.Length - 4)
        var length int32 = -1
        for line in headerText.Split("\r\n") {
            let colon = line.IndexOf(':')
            if colon <= 0 {
                throw InvalidDataException("malformed header")
            }
            let name = line.Substring(0, colon).Trim()
            let val = line.Substring(colon + 1).Trim()
            if string.Equals(name, "Content-Length", StringComparison.OrdinalIgnoreCase) {
                length = int32.Parse(val, CultureInfo.InvariantCulture)
            }
        }
        if length < 0 {
            throw InvalidDataException("missing Content-Length")
        }
        let body = [length]uint8
        var filled = 0
        while filled < length {
            let read = await ReadChunkAsync(body, filled, length - filled, token)
            if read == 0 {
                throw InvalidDataException("unexpected EOF in body")
            }
            filled += read
        }
        return JsonElement.Parse(UTF8Encoding(false, true).GetString(body), JsonDocumentOptions{MaxDepth: maxDepth, AllowDuplicateProperties: false})
    }

    private async func ReadByteAsync(token CancellationToken) Task[int32] {
        if offset >= count {
            count = await stream.ReadAsync(buffer, 0, buffer.Length, token)
            offset = 0
            if count == 0 {
                return -1
            }
        }
        let value = int32(buffer[offset])
        offset++
        return value
    }

    private async func ReadChunkAsync(dest []uint8, destOffset int32, needed int32, token CancellationToken) Task[int32] {
        if offset < count {
            let take = Math.Min(needed, count - offset)
            Buffer.BlockCopy(buffer, offset, dest, destOffset, take)
            offset += take
            return take
        }
        return await stream.ReadAsync(dest, destOffset, needed, token)
    }
}
