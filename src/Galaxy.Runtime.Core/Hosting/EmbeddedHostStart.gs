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
                        connectionToken ConnectionToken? = nil) uint32 {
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
                        result = StartValidated(process, launch!!, overrides, options, stderr, knobs, clock, windows,
                            processEnvironment ?? EnvironmentSnapshot.ReadProcess(), standalone, connectionToken)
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
                                connectionToken ConnectionToken?) uint32 {
        let duplicateKeys = List[string]()
        let environment = EnvironmentSnapshot.Create(processEnvironment, overrides, windows, duplicateKeys.Add)
        let data = launch.DataDirectory!!
        let logDirectory = Path.TrimEndingDirectorySeparator(Path.GetFullPath(launch.LogDirectory ?? Path.Combine(data, "logs")))
        let settings = process.PrepareSettings(launch)
        let level = RuntimeLogLevels.Resolve(launch.ExplicitLogLevel, settings.Snapshot.Get("logLevel")?.GetString())
        let logging = process.Logging
        let staged = StagedHostLogging(level)
        try {
            let _ = logging.TryStageStderr(staged, stderr)
            for key in duplicateKeys {
                let safeKey = SafeSlot(process, key)
                logging.EnqueueStartupWarning(staged,
                    "Warning: Duplicate process environment key '$safeKey'; keeping the ordinal-first spelling.")
            }
            if (options & FileLoggingOption) != 0U && level != RuntimeLogLevel.None {
                try {
                    if !logging.TryStageFile(staged, data, logDirectory, knobs, clock, createDirectory: standalone) {
                        throw InvalidOperationException("The process file logger is already configured.")
                    }
                } catch (error Exception) {
                    Report(stderr, "S01-027", SafeSlot(process, error.Message), variant: 2, standalone: standalone)
                }
            }
            let instanceId = Guid.NewGuid()
            let config = LaunchConfiguration(data, launch.ConfigSources, proxyMode: launch.ProxyMode, logLevel: level,
                logDirectory: logDirectory, offline: launch.Offline, offlineAllowedHosts: launch.OfflineAllowedHosts,
                fileLoggingEnabled: staged.File != nil)
            return process.OpenEngine(config, clock: clock, environment: environment, runtimeInstanceId: instanceId,
                hostLogging: staged, prepared: settings, connectionToken: connectionToken).ServerId
        } catch (Exception) {
            let cleanup = logging.AbortHostLoggingAsync(staged)
            cleanup.ConfigureAwait(false).GetAwaiter().UnsafeOnCompleted(() -> {
                let fault = cleanup.Exception
                if fault != nil && !standalone {
                    Report(stderr, "S01-027", SafeSlot(process, fault.GetBaseException().Message), variant: 3)
                }
            })
            rethrow
        }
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
            stderr.WriteLine(text)
        } catch (Exception) {
            // A broken caller-owned stderr must not replace the operation's failure sentinel.
        }
    }
}
