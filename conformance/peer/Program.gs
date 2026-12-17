package Galaxy.Conformance.Peer

import System
import System.Collections.Generic
import System.IO
import System.Text
import System.Text.Json
import System.Threading
import System.Threading.Tasks

func Main(args []string) int32 {
    var scriptPath string? = nil
    var stateFile string? = nil
    var schemaBundlePath string? = nil
    var resultsFile string? = nil
    var incarnationFile string? = nil

    var i = 0
    while i < args.Length {
        let arg = args[i]
        i++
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
            case "--results-file" {
                if i >= args.Length { return Usage() }
                resultsFile = args[i]
                i++
            }
            case "--incarnation-file" {
                if i >= args.Length { return Usage() }
                incarnationFile = args[i]
                i++
            }
            // Standard runtime launch flags passed by SDKs are accepted and ignored by the scripted peer.
            case "--stdio" or "--daemon" { }
            case "--port" or "--socket" or "--framing" or "--data-dir" or "--config-source" or
                 "--secret-store" or "--secret-store-key" or "--proxy-mode" or "--log-level" or
                 "--session-idle-timeout" or "--replay" or "--replay-mode" or "--log-dir" {
                if i >= args.Length { return Usage() }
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
        if resultsFile == nil {
            resultsFile = sf + ".results.ndjson"
        }
        if incarnationFile == nil {
            incarnationFile = sf + ".incarnation"
        }
    }

    let resultLog PeerResultLog? = if let rf = resultsFile { PeerResultLog(rf) } else { nil }
    var incarnation int32 = 0
    var claimed = false

    try {
        let incarnations = LoadIncarnations(resolvedScript)
        if let incFile = incarnationFile {
            incarnation = IncarnationStore.ClaimNext(incFile)
        }
        claimed = true
        resultLog?.WriteStarted(incarnation)

        if incarnation < 0 || incarnation >= incarnations.Count {
            let msg = "unexpected peer incarnation $incarnation (script defines ${incarnations.Count})"
            Console.Error.WriteLine(msg)
            resultLog?.WriteFailed(incarnation, msg)
            return 1
        }

        let validator = if let bundle = schemaBundlePath {
            ApiSchemaValidator.FromBundlePath(bundle)
        } else {
            ApiSchemaValidator.FromEmbeddedBundle()
        }

        let waiter IStepWaiter? = if let sf = stateFile { StepStateTailer(sf) } else { nil }
        let (stdoutStream, closeStdout) = NativeStdio.OpenOwnedStdout()
        let transport = StreamPeerTransport(
            Console.OpenStandardInput(),
            stdoutStream,
            Console.Error,
            closeStdout
        )
        try {
            let engine = PeerEngine(validator, transport, waiter, TimeProvider.System, true)
            let outcome = engine.RunAsync(incarnations[incarnation], CancellationToken.None).GetAwaiter().GetResult()
            resultLog?.WriteCompleted(incarnation, outcome.ExitCode)
            return outcome.ExitCode
        } finally {
            transport.DisposeAsync().AsTask().GetAwaiter().GetResult()
            stdoutStream.Dispose()
        }
    } catch (e Exception) {
        let message = e.Message
        Console.Error.WriteLine("galaxy-conformance-peer: $message")
        if claimed {
            resultLog?.WriteFailed(incarnation, message)
        } else {
            resultLog?.WriteFailed(0, message)
        }
        return 1
    }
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
    Console.Error.WriteLine("Usage: galaxy-conformance-peer --script <file> [--state-file <file>] [--schema-bundle <path>] [--results-file <file>] [--incarnation-file <file>]")
    return 2
}
