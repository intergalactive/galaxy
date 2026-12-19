package Galaxy.Conformance.Peer

import System
import System.Collections.Generic
import System.Globalization
import System.IO
import System.Text
import System.Text.Json
import System.Threading
import System.Threading.Tasks

async func Main(args []string) Task[int32] {
    // Cover argument diagnostics, startup, transport cleanup and verdict reporting,
    // including synchronous console writes that cannot observe cancellation.
    using let watchdog = TimeProvider.System.CreateTimer(_ -> Environment.Exit(124), nil,
        TimeSpan.FromMilliseconds(300250), Timeout.InfiniteTimeSpan)
    return await RunPeerAsync(args, watchdog)
}

async func RunPeerAsync(args []string, watchdog ITimer) Task[int32] {
    var scriptPath string? = nil
    var stateFile string? = nil
    var schemaBundlePath string? = nil
    var resultsDir string? = nil
    var incarnationFile string? = nil
    var timeoutMs int32 = 300000
    let coordinationOptions = HashSet[string](StringComparer.Ordinal)

    var i = 0
    while i < args.Length {
        let arg = args[i]
        i++
        switch arg {
            case "--script" or "--state-file" or "--schema-bundle" or "--results-dir" or
                 "--results-file" or "--incarnation-file" or "--timeout-ms" {
                let key = if arg == "--results-file" { "--results-dir" } else { arg }
                if !coordinationOptions.Add(key) {
                    Console.Error.WriteLine("Duplicate coordination option '$key'.")
                    return Usage()
                }
                if i >= args.Length || args[i].StartsWith("--", StringComparison.Ordinal) {
                    return Usage()
                }
            }
        }
        switch arg {
            case "--script" {
                if i >= args.Length { return Usage() }
                scriptPath = args[i]
                i++
            }
            case "--state-file" {
                if i >= args.Length { return Usage() }
                stateFile = args[i]
                i++
            }
            case "--schema-bundle" {
                if i >= args.Length { return Usage() }
                schemaBundlePath = args[i]
                i++
            }
            case "--results-dir" or "--results-file" {
                if i >= args.Length { return Usage() }
                resultsDir = args[i]
                i++
            }
            case "--incarnation-file" {
                if i >= args.Length { return Usage() }
                incarnationFile = args[i]
                i++
            }
            case "--timeout-ms" {
                if i >= args.Length || !int32.TryParse(args[i], NumberStyles.None, CultureInfo.InvariantCulture, out let parsedMs) || parsedMs <= 0 {
                    return Usage()
                }
                timeoutMs = parsedMs
                i++
            }
            // Standard runtime launch flags passed by SDKs are accepted and ignored by the scripted peer.
            case "--stdio" or "--daemon" { }
            case "--port" or "--socket" or "--framing" or "--data-dir" or "--config-source" or
                 "--secret-store" or "--secret-store-key" or "--proxy-mode" or "--log-level" or
                 "--session-idle-timeout" or "--replay" or "--replay-mode" or "--log-dir" {
                if i >= args.Length || args[i].StartsWith("--", StringComparison.Ordinal) { return Usage() }
                i++
            }
            default {
                Console.Error.WriteLine("Unknown argument '$arg'.")
                return Usage()
            }
        }
    }

    guard let resolvedScript = scriptPath else {
        return Usage()
    }

    if let sf = stateFile {
        if resultsDir == nil {
            resultsDir = PeerResultLog.DefaultVerdictsDir(sf)
        }
        if incarnationFile == nil {
            incarnationFile = sf + ".incarnation"
        }
    }

    let resultLog PeerResultLog? = if let rd = resultsDir { PeerResultLog(rd) } else { nil }
    var incarnation int32 = 0
    var claimed = false

    try {
        let incarnations = LoadIncarnations(resolvedScript)
        if let incFile = incarnationFile {
            incarnation = await IncarnationStore.ClaimNextAsync(incFile)
        }
        claimed = true
        if let log = resultLog {
            await log.WriteStartedAsync(incarnation)
        }

        if incarnation < 0 || incarnation >= incarnations.Count {
            let msg = "unexpected peer incarnation $incarnation (script defines ${incarnations.Count})"
            await RecordFailureAsync(resultLog, incarnation)
            Console.Error.WriteLine(msg)
            return 1
        }

        let validator = if let bundle = schemaBundlePath {
            ApiSchemaValidator.FromBundlePath(bundle)
        } else {
            ApiSchemaValidator.FromEmbeddedBundle()
        }

        let code = await RunIncarnationAsync(incarnations[incarnation], validator, stateFile, timeoutMs, watchdog)
        if let log = resultLog {
            await log.WriteCompletedAsync(incarnation, code)
        }
        return code
    } catch (e Exception) {
        let message = e.Message
        await RecordFailureAsync(resultLog, if claimed { incarnation } else { -1 })
        Console.Error.WriteLine("galaxy-conformance-peer: $message")
        return 1
    }
}

func RunIncarnationAsync(script JsonElement, validator ApiSchemaValidator, stateFile string?, timeoutMs int32, watchdog ITimer) Task[int32] {
    let waiter IStepWaiter? = if let sf = stateFile { StepStateTailer(sf) } else { nil }
    let (stdoutStream, closeStdout) = NativeStdio.OpenOwnedStdout()
    let stdin = Console.OpenStandardInput()
    let transport = StreamPeerTransport(stdin, stdoutStream, Console.Error, () -> {
        NativeStdio.CloseStdin(stdin)
        closeStdout()
    },
        NativeStdio.AvailableStdin, TimeProvider.System)
    let engine = PeerEngine(validator, transport, waiter, TimeProvider.System, true)
    return FinishIncarnationAsync(PeerLifetime.RunAsync(engine, script, timeoutMs, watchdog, TimeProvider.System),
        transport, stdoutStream)
}

internal shared class PeerLifetime {
    internal async func RunAsync(
        engine PeerEngine, script JsonElement, timeoutMs int32, watchdog ITimer, clock TimeProvider
    ) Task[int32] {
        using let lifetime = CancellationTokenSource(TimeSpan.FromMilliseconds(timeoutMs), clock)
        let _ = watchdog.Change(TimeSpan.FromMilliseconds(int64(timeoutMs) + 250), Timeout.InfiniteTimeSpan)
        try {
            let outcome = await engine.RunAsync(script, lifetime.Token)
            return outcome.ExitCode
        } catch (OperationCanceledException) {
            if lifetime.IsCancellationRequested {
                throw TimeoutException("peer timed out after $timeoutMs ms")
            }
            rethrow
        }
    }
}

async func FinishIncarnationAsync(run Task[int32], transport StreamPeerTransport, standardOutput Stream) Task[int32] {
    using let stdout = standardOutput
    try {
        return await run
    } finally {
        await transport.DisposeAsync()
    }
}

func RecordFailureAsync(log PeerResultLog?, incarnation int32) Task {
    if let verdicts = log {
        return if incarnation < 0 { verdicts.WriteStartupFailureAsync() }
               else { verdicts.WriteFailedAsync(incarnation) }
    }
    return Task.CompletedTask
}

func LoadIncarnations(path string) List[JsonElement] {
    let root = PeerJson.ParseBytes(File.ReadAllBytes(path))
    let result = List[JsonElement]()
    if root.ValueKind == JsonValueKind.Array {
        result.Add(root)
        return result
    }
    if root.ValueKind == JsonValueKind.Object && root.TryGetProperty("incarnations", out let arr) && arr.ValueKind == JsonValueKind.Array {
        for item in arr.EnumerateArray() {
            result.Add(item)
        }
        return result
    }
    throw InvalidDataException("Peer script file '$path' must be an array or an object with 'incarnations'.")
}

func Usage() int32 {
    Console.Error.WriteLine("Usage: galaxy-conformance-peer --script <file> [--state-file <file>] [--schema-bundle <path>] [--results-dir <dir>] [--incarnation-file <file>] [--timeout-ms <ms>]")
    return 2
}
