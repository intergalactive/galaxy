package Galaxy.Conformance.SelfTest

import Galaxy.Conformance.Patterns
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

@assembly: System.Runtime.CompilerServices.InternalsVisibleTo("Galaxy.Conformance.Tests")

// Suite-only raw JSON-RPC client driver for wire-tier conformance self-tests.
// Isolated under conformance/selftest/ and never counted as an SDK driver.
async func Main(args []string) Task[int32] {
    if args.Length != 2 || args[0] != "--conformance-protocol" || args[1] != "1" {
        Console.Error.WriteLine("Usage: galaxy-conformance-selftest-driver --conformance-protocol 1")
        return 2
    }
    Console.InputEncoding = UTF8Encoding(false, true)
    Console.OutputEncoding = UTF8Encoding(false)
    let driver = SelfTestDriver()
    return await driver.RunAsync()
}

internal class PendingCall {
    internal let StepId string
    internal let RpcId int64
    internal var Connection PeerConnection? = nil
    internal var RequestWritten bool = false
    internal var CancelRequested bool = false
    internal let Completion TaskCompletionSource[JsonElement] = TaskCompletionSource[JsonElement](TaskCreationOptions.RunContinuationsAsynchronously)

    internal init(stepId string, rpcId int64) {
        StepId = stepId
        RpcId = rpcId
    }
}

internal class PeerConnection {
    private let process Process
    private let waitForExit Func[Process, CancellationToken, Task]
    internal let WriteGate SemaphoreSlim = SemaphoreSlim(1, 1)
    internal let StderrDrain Task
    internal var FramesReceived int32 = 0
    private var disposed int32 = 0

    internal init(start ProcessStartInfo, waitForExit Func[Process, CancellationToken, Task]?) {
        process = Process.Start(start) ?? throw IOException("failed to start peer '${start.FileName}'")
        this.waitForExit = waitForExit ?? ((child Process, token CancellationToken) -> child.WaitForExitAsync(token))
        StderrDrain = process.StandardError.BaseStream.CopyToAsync(Stream.Null)
    }

    internal prop Input Stream -> process.StandardInput.BaseStream
    internal prop Output Stream -> process.StandardOutput.BaseStream
    internal prop ExitCode int32 -> process.ExitCode
    internal prop HasExited bool -> process.HasExited

    internal func CloseInput() { process.StandardInput.Close() }
    internal func Kill() { process.Kill(true) }
    internal func DisposeProcess() { process.Dispose() }
    internal func WaitForExitAsync(token CancellationToken) Task -> waitForExit(process, token)
    internal func TryMarkDisposed() bool -> Interlocked.Exchange(ref disposed, 1) == 0
}

public class SelfTestDriver {
    private const MaxDepth int32 = 1100
    private const MaxHeaderBytes int32 = 65536
    private const MaxBodyBytes int32 = 16 * 1024 * 1024
    private const MaxTotalRespawns int32 = 10
    private const MaxConsecutiveZeroFrameExits int32 = 3

    private let input TextReader
    private let output TextWriter
    private let beforeRespawnPublish Func[Task]?
    private let waitForExit Func[Process, CancellationToken, Task]?
    private let stdoutGate Object = Object()
    private let stateGate Object = Object()
    private let pendingByRpcId ConcurrentDictionary[int64, PendingCall] = ConcurrentDictionary[int64, PendingCall]()
    private let pendingByStepId ConcurrentDictionary[string, PendingCall] = ConcurrentDictionary[string, PendingCall]()
    private let backgroundSteps List[Task] = List[Task]()
    private let peerPumps List[Task] = List[Task]()

    private var peerPath string? = nil
    private var peerArgs List[string] = List[string]()
    private var current PeerConnection? = nil
    private var retiring PeerConnection? = nil
    private var inProgressRespawn TaskCompletionSource[bool]? = nil
    private var readySignal TaskCompletionSource[bool] = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
    private var stopping bool = false
    private var started bool = false
    private var terminal bool = false
    private var nextRpcId int64 = 0
    private var totalRespawns int32 = 0
    private var consecutiveZeroFrameExits int32 = 0
    private var spawnedCount int32 = 0
    private var disposedCount int32 = 0

    public prop SpawnedProcessCount int32 -> Interlocked.CompareExchange(ref spawnedCount, 0, 0)
    public prop DisposedProcessCount int32 -> Interlocked.CompareExchange(ref disposedCount, 0, 0)

    public convenience init() {
        init(Console.In, Console.Out, nil)
    }

    public convenience init(input TextReader, output TextWriter, beforeRespawnPublish Func[Task]?) {
        init(input, output, beforeRespawnPublish, nil)
    }

    internal init(input TextReader, output TextWriter, beforeRespawnPublish Func[Task]?, waitForExit Func[Process, CancellationToken, Task]?) {
        this.input = input
        this.output = output
        this.beforeRespawnPublish = beforeRespawnPublish
        this.waitForExit = waitForExit
    }

    public async func RunAsync() Task[int32] {
        var code = 0
        try {
            await RunProtocolAsync()
        } catch (e Exception) {
            Console.Error.WriteLine("selftest-driver: ${e.Message}")
            code = 1
        }
        await ShutdownPeerAsync(code != 0)
        await Task.WhenAll(backgroundSteps)
        return code
    }

    private async func RunProtocolAsync() Task {
        while let line = await input.ReadLineAsync() {
            if string.IsNullOrWhiteSpace(line) {
                continue
            }
            let step = ConformanceJson.Parse(line, MaxDepth)
            let stepId = step.GetProperty("id").GetString()!!
            let op = step.GetProperty("op").GetString()!!
            let isAsync = step.TryGetProperty("async", out let asyncEl) && asyncEl.GetBoolean()
            let args = step.GetProperty("args")

            if op == "rpc" && isAsync {
                backgroundSteps.Add(ExecuteRpcStepAsync(stepId, args))
            } else {
                await ExecuteStepAsync(stepId, op, args)
            }
        }
    }

    private async func ExecuteStepAsync(stepId string, op string, args JsonElement) Task {
        switch op {
            case "client.new" {
                HandleClientNew(stepId, args)
            }
            case "client.start" {
                await HandleClientStartAsync(stepId)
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

    private async func HandleClientStartAsync(stepId string) Task {
        guard let path = peerPath else {
            EmitError(stepId, "startupFailed", nil, "client.new must run before client.start", nil)
            return
        }
        try {
            lock stateGate {
                stopping = false
                started = true
                terminal = false
                totalRespawns = 0
                consecutiveZeroFrameExits = 0
                readySignal = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
            }
            await SpawnPeerAsync()
            EmitResult(stepId, JsonElement.Parse("null"))
        } catch (e Exception) {
            lock stateGate {
                PublishTerminalLocked()
            }
            EmitError(stepId, "startupFailed", nil, e.Message, nil)
        }
    }

    private async func ExecuteRpcStepAsync(stepId string, args JsonElement) Task {
        let method = args.GetProperty("method").GetString()!!
        let parameters = args.GetProperty("params")
        let pending = RegisterLogicalCall(stepId)
        let rpcId = pending.RpcId

        try {
            let connection = await BindWhenReadyAsync(pending)
            if connection == nil {
                EmitError(stepId, "recoveryFailed", nil, "peer connection is not available", nil)
                return
            }
            let request = BuildRequestFrame(rpcId, method, parameters)
            await WriteFrameAsync(connection, request)
            if MarkRequestWritten(pending) {
                await WriteOwnedCancellationAsync(pending, connection)
            }
            let response = await pending.Completion.Task
            if response.TryGetProperty("result", out let resultEl) {
                EmitResult(stepId, resultEl)
            } else if response.TryGetProperty("error", out let errorEl) {
                let code = errorEl.GetProperty("code")
                let message = errorEl.GetProperty("message").GetString()!!
                let kind = if ExactJsonNumber.TryGetIntegerKey(code, out let key) && key == "-328e2" { "cancelled" } else { "rpcError" }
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

    private func RegisterLogicalCall(stepId string) PendingCall {
        lock stateGate {
            nextRpcId++
            let call = PendingCall(stepId, nextRpcId)
            if !pendingByStepId.TryAdd(stepId, call) {
                throw InvalidDataException("duplicate pending RPC step")
            }
            return call
        }
    }

    private async func BindWhenReadyAsync(call PendingCall) Task[PeerConnection?] {
        while true {
            var ready Task[bool]? = nil
            lock stateGate {
                if stopping || !started || terminal {
                    return nil
                }
                if let connection = current {
                    call.Connection = connection
                    let _ = pendingByRpcId.TryAdd(call.RpcId, call)
                    return connection
                }
                if inProgressRespawn != nil {
                    ready = readySignal.Task
                }
            }
            if ready == nil || !await ready {
                return nil
            }
        }
    }

    private async func HandleCancelAsync(stepId string, args JsonElement) Task {
        let targetStep = args.GetProperty("step").GetString()!!
        try {
            let (pending, connection) = RequestCancellation(targetStep)
            if let owner = connection {
                await WriteOwnedCancellationAsync(pending, owner)
            }
            EmitResult(stepId, JsonElement.Parse("null"))
        } catch (e Exception) {
            EmitError(stepId, "runtimeRestarted", nil, e.Message, nil)
        }
    }

    private func RequestCancellation(stepId string) (PendingCall, PeerConnection?) {
        lock stateGate {
            if !pendingByStepId.TryGetValue(stepId, out let call) || stopping || terminal ||
               (call.Connection != nil && call.Connection != current) || call.Completion.Task.IsCompleted {
                throw IOException("RPC is no longer pending on an active connection")
            }
            let send = call.RequestWritten && !call.CancelRequested
            call.CancelRequested = true
            return (call, if send { call.Connection } else { nil })
        }
    }

    private func MarkRequestWritten(call PendingCall) bool {
        lock stateGate {
            call.RequestWritten = true
            return call.CancelRequested && call.Connection == current && !call.Completion.Task.IsCompleted
        }
    }

    private func WriteOwnedCancellationAsync(call PendingCall, connection PeerConnection) Task {
        return WriteFrameAsync(connection, BuildCancelFrame(call.RpcId), call)
    }

    private func StartOwnedCancellation(call PendingCall, connection PeerConnection, header []uint8, body []uint8) Task {
        lock stateGate {
            if stopping || current != connection || call.Connection != connection {
                throw IOException("RPC connection has retired")
            }
            if call.Completion.Task.IsCompleted {
                return Task.CompletedTask
            }
            return WriteFrameBytesAsync(connection.Input, header, body)
        }
    }

    private async func HandleClientStopAsync(stepId string) Task {
        await ShutdownPeerAsync(false)
        EmitResult(stepId, JsonElement.Parse("[]"))
    }

    private func StartPeerProcess() PeerConnection {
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
        let connection = PeerConnection(start, waitForExit)
        let _ = Interlocked.Increment(ref spawnedCount)
        return connection
    }

    private async func SpawnPeerAsync() Task {
        let connection = StartPeerProcess()
        var published = false
        lock stateGate {
            if !stopping {
                peerPumps.Add(Task.Run(() -> PumpPeerAsync(connection)))
                current = connection
                let _ = readySignal.TrySetResult(true)
                published = true
            } else {
                let _ = readySignal.TrySetResult(false)
            }
        }
        if !published {
            await DisposeConnectionAsync(connection, true)
        }
    }

    private async func PumpPeerAsync(connection PeerConnection) Task {
        let reader = FrameReader(connection.Output, MaxDepth, MaxHeaderBytes, MaxBodyBytes)
        try {
            while true {
                let (frame, rawId) = await reader.ReadFrameAsync(CancellationToken.None)
                if frame.ValueKind == JsonValueKind.Undefined {
                    break
                }
                connection.FramesReceived++
                await DispatchInboundFrameAsync(connection, frame, rawId)
            }
        } catch (Exception) {
        }

        // Retire the transport before waking callers, independently of the process exit.
        var shouldRespawn = false
        var attempt int32 = 0
        var respawnGate TaskCompletionSource[bool]? = nil
        lock stateGate {
            if current == connection {
                current = nil
            }
            retiring = connection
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
                    respawnGate = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
                    inProgressRespawn = respawnGate
                    shouldRespawn = true
                } else {
                    PublishTerminalLocked()
                }
            } else {
                PublishTerminalLocked()
            }
        }

        // Fail only in-flight RPC calls that belonged to this lost connection.
        for kv in pendingByRpcId.ToArray() {
            if kv.Value.Connection == connection && pendingByRpcId.TryRemove(kv.Key, out let call) {
                let _ = call.Completion.TrySetException(IOException("peer transport closed"))
            }
        }

        let exitCode = await ObserveExitAsync(connection).ConfigureAwait(false)
        if exitCode.HasValue {
            await DisposeConnectionAsync(connection, false)
        }
        lock stateGate {
            if exitCode.HasValue && retiring == connection {
                retiring = nil
            }
        }

        if shouldRespawn {
            let gate = respawnGate!!
            var replacement PeerConnection? = nil
            try {
                var abortedBeforeSpawn = false
                lock stateGate {
                    abortedBeforeSpawn = stopping || !exitCode.HasValue
                }
                if abortedBeforeSpawn {
                    lock stateGate {
                        PublishTerminalLocked()
                    }
                    return
                }

                let spawned = StartPeerProcess()
                replacement = spawned
                if let hook = beforeRespawnPublish {
                    await hook()
                }

                var published = false
                lock stateGate {
                    if stopping {
                        PublishTerminalLocked()
                    } else {
                        peerPumps.Add(Task.Run(() -> PumpPeerAsync(spawned)))
                        current = spawned
                        replacement = nil
                        let _ = readySignal.TrySetResult(true)
                        published = true
                    }
                }
                if !published {
                    await DisposeConnectionAsync(spawned, true)
                    return
                }
                EmitRecovery("restarted", exitCode.Value, attempt)
            } catch (Exception) {
                if let rep = replacement {
                    await DisposeConnectionAsync(rep, true)
                }
                lock stateGate {
                    PublishTerminalLocked()
                }
            } finally {
                lock stateGate {
                    if inProgressRespawn == gate {
                        inProgressRespawn = nil
                    }
                }
                let _ = gate.TrySetResult(true)
            }
        }
    }

    private func PublishTerminalLocked() {
        terminal = true
        let _ = readySignal.TrySetResult(false)
    }

    private async func ObserveExitAsync(connection PeerConnection) Task[int32?] {
        try {
            await connection.WaitForExitAsync(CancellationToken.None).ConfigureAwait(false)
            let code = connection.ExitCode
            await ObserveStderrAsync(connection.StderrDrain).ConfigureAwait(false)
            return code
        } catch (InvalidOperationException) {
            return nil
        } catch (Win32Exception) {
            return nil
        }
    }

    private async func ObserveStderrAsync(drain Task) Task {
        try {
            await drain.ConfigureAwait(false)
        } catch (Exception) {
        }
    }

    private async func DispatchInboundFrameAsync(connection PeerConnection, frame JsonElement, rawId string?) Task {
        let hasMethod = frame.TryGetProperty("method", out let methodEl) && methodEl.ValueKind == JsonValueKind.String
        let hasId = frame.TryGetProperty("id", out let idEl)

        if !hasMethod && hasId && ExactJsonNumber.TryGetInt64(idEl, out let rpcId) {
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
                let errorReply = BuildErrorReplyFrame(rawId ?? idEl.GetRawText(), -32601, "Unhandled method $method")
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

    private async func ShutdownPeerAsync(force bool) Task {
        var conn PeerConnection? = nil
        var pendingRespawn TaskCompletionSource[bool]? = nil
        lock stateGate {
            stopping = true
            conn = current ?? retiring
            current = nil
            pendingRespawn = inProgressRespawn
            PublishTerminalLocked()
        }
        for kv in pendingByRpcId.ToArray() {
            if pendingByRpcId.TryRemove(kv.Key, out let call) {
                let _ = call.Completion.TrySetException(IOException("client stopped"))
            }
        }
        if let active = conn {
            try {
                active.CloseInput()
            } catch (Exception) {
            }
            if force {
                RequestKill(active)
            }
        }
        if let waitRespawn = pendingRespawn {
            await waitRespawn.Task
        }
        // The pump owns the exit wait. Concurrent WaitForExitAsync calls mutate
        // the same Process.Exited delegate; a lost handler can strand a waiter.
        await Task.WhenAll(peerPumps)
        if let active = conn {
            await DisposeConnectionAsync(active, force)
        }
    }

    private func RequestKill(connection PeerConnection) {
        try {
            if !connection.HasExited {
                connection.Kill()
            }
        } catch (InvalidOperationException) {
        } catch (Win32Exception) {
        }
    }

    private async func DisposeConnectionAsync(connection PeerConnection, force bool) Task {
        if !connection.TryMarkDisposed() {
            return
        }
        try {
            if force && !connection.HasExited {
                RequestKill(connection)
                using let deadline = CancellationTokenSource(TimeSpan.FromSeconds(1))
                await connection.WaitForExitAsync(deadline.Token)
            }
        } catch (OperationCanceledException) {
        } catch (InvalidOperationException) {
        } catch (Win32Exception) {
        } finally {
            connection.DisposeProcess()
            let _ = Interlocked.Increment(ref disposedCount)
        }
    }

    private async func WriteFrameAsync(connection PeerConnection, body []uint8, owner PendingCall? = nil) Task {
        let header = Encoding.ASCII.GetBytes("Content-Length: ${body.Length.ToString(CultureInfo.InvariantCulture)}\r\n\r\n")
        await connection.WriteGate.WaitAsync()
        try {
            let write = if let call = owner { StartOwnedCancellation(call, connection, header, body) }
                        else { WriteFrameBytesAsync(connection.Input, header, body) }
            await write.ConfigureAwait(false)
        } finally {
            let _ = connection.WriteGate.Release()
        }
    }

    private async func WriteFrameBytesAsync(stream Stream, header []uint8, body []uint8) Task {
        await stream.WriteAsync(header, 0, header.Length)
        await stream.WriteAsync(body, 0, body.Length)
        await stream.FlushAsync()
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

    private func BuildErrorReplyFrame(rawId string, code int32, message string) []uint8 {
        using let ms = MemoryStream()
        using let writer = Utf8JsonWriter(ms, JsonWriterOptions{MaxDepth: MaxDepth})
        writer.WriteStartObject()
        writer.WriteString("jsonrpc", "2.0")
        writer.WritePropertyName("id")
        writer.WriteRawValue(rawId, skipInputValidation: true)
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

    private func EmitError(stepId string, errorKind string, code JsonElement?, message string, problems List[string]?) {
        using let ms = MemoryStream()
        using let writer = Utf8JsonWriter(ms, JsonWriterOptions{MaxDepth: MaxDepth})
        writer.WriteStartObject()
        writer.WriteString("kind", "error")
        writer.WriteString("step", stepId)
        writer.WriteString("errorKind", errorKind)
        if let c = code {
            writer.WritePropertyName("code")
            c.WriteTo(writer)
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
            output.Write(line)
            output.Write('\n')
            output.Flush()
        }
    }
}

// Independent raw Content-Length frame reader for the suite self-test client.
internal class FrameReader {
    private let stream Stream
    private let maxDepth int32
    private let maxHeaderBytes int32
    private let maxBodyBytes int32
    private let buffer []uint8 = [8192]uint8
    private var offset int32 = 0
    private var count int32 = 0

    internal init(stream Stream, maxDepth int32, maxHeaderBytes int32, maxBodyBytes int32) {
        this.stream = stream
        this.maxDepth = maxDepth
        this.maxHeaderBytes = maxHeaderBytes
        this.maxBodyBytes = maxBodyBytes
    }

    internal async func ReadFrameAsync(token CancellationToken) Task[(JsonElement, string?)] {
        let headerStream = MemoryStream()
        var state = 0
        while true {
            let b = await ReadByteAsync(token)
            if b < 0 {
                if headerStream.Length == 0 {
                    return (JsonElement(), nil)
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
        if length > maxBodyBytes {
            throw InvalidDataException("Content-Length $length exceeds maximum body size $maxBodyBytes")
        }
        let bodyStream = MemoryStream(Math.Min(length, 8192))
        let chunk = [Math.Min(length, 8192)]uint8
        var filled = 0
        while filled < length {
            let toRead = Math.Min(chunk.Length, length - filled)
            let read = await ReadChunkAsync(chunk, 0, toRead, token)
            if read == 0 {
                throw InvalidDataException("unexpected EOF in body")
            }
            bodyStream.Write(chunk, 0, read)
            filled += read
        }
        return ConformanceJson.ParseWire(bodyStream.ToArray(), maxDepth)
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
