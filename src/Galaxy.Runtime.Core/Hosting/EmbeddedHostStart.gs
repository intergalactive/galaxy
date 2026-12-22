package Galaxy.Runtime.Core

import Galaxy.Base.Concurrency
import Galaxy.Base.Configuration
import Galaxy.Base.Redaction
import Galaxy.Base.Strings
import System
import System.Collections.Generic
import System.IO
import System.Text
import System.Text.Json
import System.Threading
import System.Threading.Tasks

internal shared class EmbeddedHostStart {
    internal const FileLoggingOption uint32 = 4U
    private const KnownOptions uint32 = 15U
    private let strictUtf8 UTF8Encoding = UTF8Encoding(false, true)

    internal func Start(process ProcessScope, argvJson ReadOnlyMemory[uint8]?, envJson ReadOnlyMemory[uint8]?,
                        options uint32, stderr TextWriter, knobs EnvironmentKnobRegistry, clock TimeProvider,
                        processEnvironment IEnumerable[KeyValuePair[string, string]]? = nil, standalone bool = false,
                        connectionToken ConnectionToken? = nil,
                        captureProcessEnvironment Func[IEnumerable[KeyValuePair[string, string]]]? = nil) uint32 {
        if (options & ~KnownOptions) != 0U || ManagedConnection.InCallback { return 0U }
        let windows = OperatingSystem.IsWindows()
        let argv = List[string]()
        let overrides = Dictionary[string, string](StringComparer.Ordinal)
        if !Decode(argvJson, envJson, argv, overrides, windows) { return 0U }
        try {
            let (launch, diagnostic, _) = LaunchArguments.Parse(argv)
            if diagnostic != nil {
                if !standalone { ReportFailure(stderr, diagnostic.Format(value -> SafeSlot(process, value))) }
                return 0U
            }
            var result = 0U
            let worker = DedicatedThreadFactory.Start(DedicatedThreadNames.RuntimeHostStart,
                ThreadStart(() -> {
                    try {
                        let readProcess Func[IEnumerable[KeyValuePair[string, string]]] =
                            captureProcessEnvironment ?? (() -> EnvironmentSnapshot.ReadProcess())
                        let captureProxy Func[FetchProxyEnvironment]? =
                            if standalone { () -> FetchProxyEnvironment.CaptureSnapshot(readProcess(), windows) } else { nil }
                        result = StartValidated(process, launch!!, overrides, options, stderr, knobs, clock, windows,
                            processEnvironment ?? readProcess(), standalone, connectionToken, captureProxy)
                    } catch (error Exception) {
                        if !standalone { ReportFailure(stderr, SafeSlot(process, error.Message)) }
                    }
                }))
            // This API is the synchronous entry point for callers that may have small stacks.
            WaitForStart(worker)
            return result
        } catch (error Exception) {
            if !standalone { ReportFailure(stderr, SafeSlot(process, error.Message)) }
            return 0U
        }
    }

    private func WaitForStart(worker Thread) {
        var interrupted = false
        try {
            for {
                try {
                    worker.Join()
                    break
                } catch (ThreadInterruptedException) {
                    interrupted = true
                }
            }
        } finally {
            if interrupted { Thread.CurrentThread.Interrupt() }
        }
    }

    private func Decode(argvJson ReadOnlyMemory[uint8]?, envJson ReadOnlyMemory[uint8]?, argv List[string],
                        overrides Dictionary[string, string], windows bool) bool {
        try {
            if let bytes = argvJson {
                let _ = strictUtf8.GetCharCount(bytes.Span)
                using let document = JsonDocument.Parse(bytes)
                let root = document.RootElement
                if root.ValueKind == JsonValueKind.Array {
                    for item in root.EnumerateArray() {
                        if item.ValueKind != JsonValueKind.String { return false }
                        argv.Add(item.GetString()!!)
                    }
                } else if root.ValueKind != JsonValueKind.Null { return false }
            }
            if let bytes = envJson {
                let _ = strictUtf8.GetCharCount(bytes.Span)
                using let document = JsonDocument.Parse(bytes)
                let root = document.RootElement
                if root.ValueKind == JsonValueKind.Object {
                    for item in root.EnumerateObject() {
                        if item.Value.ValueKind != JsonValueKind.String { return false }
                        if windows && !Ascii.IsValid(item.Name.AsSpan()) { return false }
                        let name = EnvironmentSnapshot.CanonicalKey(item.Name, windows)
                        let value = item.Value.GetString()!!
                        if windows {
                            if !overrides.TryAdd(name, value) { return false }
                        } else { overrides[name] = value }
                    }
                } else if root.ValueKind != JsonValueKind.Null { return false }
            }
            return true
        } catch (JsonException) {
            return false
        } catch (DecoderFallbackException) {
            return false
        } catch (InvalidOperationException) {
            // JsonElement string accessors reject incomplete surrogate escape pairs.
            return false
        }
    }

    private func StartValidated(process ProcessScope, launch LaunchConfiguration, overrides IReadOnlyDictionary[string, string],
                                options uint32, stderr TextWriter, knobs EnvironmentKnobRegistry, clock TimeProvider,
                                windows bool, processEnvironment IEnumerable[KeyValuePair[string, string]], standalone bool,
                                connectionToken ConnectionToken?, captureProviderProxy Func[FetchProxyEnvironment]?) uint32 {
        let duplicateKeys = List[string]()
        let environment = EnvironmentSnapshot.Create(processEnvironment, overrides, windows, duplicateKeys.Add)
        let data = launch.DataDirectory!!
        let logDirectory = Path.TrimEndingDirectorySeparator(Path.GetFullPath(launch.LogDirectory ?? Path.Combine(data, "logs")))
        let settings = process.PrepareSettings(launch)
        let level = RuntimeLogLevels.Resolve(launch.ExplicitLogLevel, settings.Snapshot.Get("logLevel")?.GetString())
        let logging = process.Logging
        let requested = HostLoggingSettings(level, logDirectory,
            (options & FileLoggingOption) != 0U && level != RuntimeLogLevel.None)
        var fileFailure Exception? = nil
        let engine = process.OpenEngine(launch, clock: clock, environment: environment, runtimeInstanceId: Guid.NewGuid(),
            prepared: settings, connectionToken: connectionToken, captureProviderProxy: captureProviderProxy, completeLaunch: started -> {
                started.OwnedStderr = logging.RegisterStderr(stderr)
                let (effective, failure, published) = logging.CommitHostLogging(requested, data, knobs, clock)
                fileFailure = failure
                if !published {
                    let differences = List[string]()
                    if requested.Level != effective.Level { differences.Add("--log-level") }
                    let comparison = if windows { StringComparison.OrdinalIgnoreCase } else { StringComparison.Ordinal }
                    if !string.Equals(requested.Directory, effective.Directory, comparison) { differences.Add("--log-dir") }
                    if requested.FileLogging != effective.FileLogging { differences.Add("fileLogging") }
                    if differences.Count != 0 {
                        logging.QueueStartDiagnostic(stderr,
                            "Warning: Using the process logging settings; ignoring differences in ${string.Join(", ", differences)}.")
                    }
                }
                let effectiveLaunch = LaunchConfiguration(data, launch.ConfigSources, proxyMode: launch.ProxyMode, logLevel: effective.Level,
                    logDirectory: effective.Directory, offline: launch.Offline, offlineAllowedHosts: launch.OfflineAllowedHosts,
                    fileLoggingEnabled: effective.FileLogging)
                effectiveLaunch.ModelFamily = launch.ModelFamily
                return effectiveLaunch
            })
        if fileFailure != nil {
            Report(stderr, "S01-027", SafeSlot(process, fileFailure.Message), variant: 2, standalone: standalone)
        }
        for key in duplicateKeys {
            let safeKey = SafeSlot(process, key)
            logging.EnqueueStartupWarning(
                "Warning: Duplicate process environment key '$safeKey'; keeping the ordinal-first spelling.")
        }
        return engine.ServerId
    }

    private func SafeSlot(process ProcessScope, value string) string {
        let redacted = process.Redaction.RedactLogText(value)
        let escaped = LaunchDiagnostic.Escape(redacted)
        return if escaped != redacted && process.Redaction.HasRegisteredMatch(escaped) {
            RedactionFilter.Marker
        } else { escaped }
    }

    private func ReportFailure(stderr TextWriter, reason string) -> Report(stderr, "S01-026", reason)

    private func Report(stderr TextWriter, id string, reason string, variant int32 = 0, standalone bool = false) {
        let text = InterfaceStrings.Format(id, variant, []StringSlot{StringSlot("error", reason)})
        WriteDiagnostic(stderr, if standalone { "galaxy-runtime: " + text } else { text })
    }

    private func WriteDiagnostic(stderr TextWriter, text string) {
        try {
            StderrDispatcher.ForWriter(stderr).WriteDiagnosticLine(text)
        } catch (Exception) {
            // A broken caller-owned stderr must not replace the operation's failure sentinel.
        }
    }
}
