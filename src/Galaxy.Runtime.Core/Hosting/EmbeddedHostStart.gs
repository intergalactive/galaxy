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
    private const DisablePowerShellPrewarmOption uint32 = 2U
    internal const FileLoggingOption uint32 = 4U
    private const KnownOptions uint32 = 15U
    private let strictUtf8 UTF8Encoding = UTF8Encoding(false, true)

    internal func Start(process ProcessScope, argvJson ReadOnlyMemory[uint8]?, envJson ReadOnlyMemory[uint8]?,
                        options uint32, stderr TextWriter, knobs EnvironmentKnobRegistry, clock TimeProvider,
                        standalone bool = false, connectionToken ConnectionToken? = nil,
                        executionLaunchers ExecutionLaunchers? = nil, runtimeModulePath string? = nil) uint32 {
        if (options & ~KnownOptions) != 0U || ManagedConnection.InCallback { return 0U }
        let windows = OperatingSystem.IsWindows()
        let argv = List[string]()
        let overrides = Dictionary[string, string](StringComparer.Ordinal)
        if !Decode(argvJson, envJson, argv, overrides, windows) { return 0U }
        try {
            let (launch, diagnostic, _) = LaunchArguments.Parse(argv)
            if diagnostic != nil {
                if !standalone {
                    let text = diagnostic.Format(value -> SafeSlot(process, value))
                    if diagnostic.Id == "S01-026" { WriteDiagnostic(process, stderr, text) }
                    else { ReportFailure(process, stderr, text) }
                }
                return 0U
            }
            return StartParsed(process, launch!!, overrides, options, stderr, knobs, clock, windows,
                standalone, connectionToken, executionLaunchers, runtimeModulePath)
        } catch (error Exception) {
            if !standalone { ReportFailure(process, stderr, SafeSlot(process, error.Message)) }
            return 0U
        }
    }

    internal func StartParsed(process ProcessScope, launch LaunchConfiguration, overrides IReadOnlyDictionary[string, string],
                              options uint32, stderr TextWriter, knobs EnvironmentKnobRegistry, clock TimeProvider,
                              windows bool, standalone bool, connectionToken ConnectionToken?,
                              executionLaunchers ExecutionLaunchers?, runtimeModulePath string? = nil) uint32 {
        if !launch.Parsed || (options & ~KnownOptions) != 0U || ManagedConnection.InCallback { return 0U }
        try {
            var result = 0U
            let worker = DedicatedThreadFactory.Start(DedicatedThreadNames.RuntimeHostStart,
                ThreadStart(() -> {
                    try {
                        var launchers = executionLaunchers
                        if !standalone {
                            let (helper, path, reason) = ContainmentHelper.Resolve(launch.ContainmentHelperPath, runtimeModulePath)
                            if helper == nil {
                                ReportFailure(process, stderr, InterfaceStrings.Format("S01-077",
                                    []StringSlot{StringSlot("path", SafeSlot(process, path)), StringSlot("reason", SafeSlot(process, reason!!))}))
                                return
                            }
                            let pipeDirectory = if windows { nil } else { Path.GetFullPath(Path.GetTempPath()) }
                            launchers = ExecutionLaunchers(helper, unixPipeDirectory: pipeDirectory)
                        }
                        result = StartValidated(process, launch, overrides, options, stderr, knobs, clock, windows,
                            standalone, connectionToken, launchers, runtimeModulePath)
                    } catch (error Exception) {
                        if !standalone { ReportFailure(process, stderr, SafeSlot(process, error.Message)) }
                    }
                }))
            // This API is the synchronous entry point for callers that may have small stacks.
            WaitForStart(worker)
            return result
        } catch (error Exception) {
            if !standalone { ReportFailure(process, stderr, SafeSlot(process, error.Message)) }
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

    internal func StartValidated(process ProcessScope, launch LaunchConfiguration, overrides IReadOnlyDictionary[string, string],
                                options uint32, stderr TextWriter, knobs EnvironmentKnobRegistry, clock TimeProvider,
                                windows bool, standalone bool, connectionToken ConnectionToken?,
                                executionLaunchers ExecutionLaunchers?, runtimeModulePath string? = nil) uint32 {
        let startupEnvironment = if standalone { launch.StartupEnvironmentOverlay } else { nil }
        let (environment, startupProxy) = FetchStartupEnvironment.Capture(knobs, overrides, windows, startupEnvironment)
        let captureProviderProxy Func[FetchProxyEnvironment]? =
            if standalone { () -> FetchStartupEnvironment.CaptureLiveProxy(knobs, windows, startupEnvironment) } else { nil }
        let data = launch.DataDirectory!!
        let logDirectory = Path.TrimEndingDirectorySeparator(Path.GetFullPath(launch.LogDirectory ?? Path.Combine(data, "logs")))
        let settings = process.PrepareSettings(launch)
        let level = RuntimeLogLevels.Resolve(launch.ExplicitLogLevel, settings.Snapshot.Get("logLevel")?.GetString())
        let logging = process.Logging
        let requested = HostLoggingSettings(level, logDirectory,
            (options & FileLoggingOption) != 0U && level != RuntimeLogLevel.None)
        var fileFailure Exception? = nil
        let engine = process.OpenEngine(launch, clock: clock, environment: environment, runtimeInstanceId: Guid.NewGuid(),
            prepared: settings, connectionToken: connectionToken, captureProviderProxy: captureProviderProxy, startupProxy: startupProxy,
            knobs: knobs, executionLaunchers: executionLaunchers, runtimeModulePath: runtimeModulePath,
            completeLaunch: started -> {
                started.PowerShellPrewarmEnabled = windows && !launch.DisablePowerShellPrewarm &&
                    (options & DisablePowerShellPrewarmOption) == 0U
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
                let effectiveLaunch = LaunchConfiguration(data, launch.ConfigSources, secretStore: launch.SecretStore,
                    proxyMode: launch.ProxyMode, logLevel: effective.Level,
                    logDirectory: effective.Directory, offline: launch.Offline, offlineAllowedHosts: launch.OfflineAllowedHosts,
                    replayRecordingPath: launch.ReplayRecordingPath, replayMode: launch.ReplayMode,
                    sessionIdleTimeout: launch.SessionIdleTimeout, fileLoggingEnabled: effective.FileLogging)
                effectiveLaunch.ReplayIndex = launch.ReplayIndex
                effectiveLaunch.IgnoredSessionIdleTimeout = launch.IgnoredSessionIdleTimeout
                effectiveLaunch.ModelFamily = launch.ModelFamily
                effectiveLaunch.BundledBinaryRoot = launch.BundledBinaryRoot
                effectiveLaunch.DisablePowerShellPrewarm = launch.DisablePowerShellPrewarm
                return effectiveLaunch
            })
        if fileFailure != nil {
            Report(process, stderr, "S01-027", SafeSlot(process, fileFailure.Message), variant: 2, standalone: standalone)
        }
        if standalone {
            let http = if let value = startupProxy.HttpProxy { StandaloneStartupEnvironment.ProxyForLog(value) } else { "unset" }
            let https = if let value = startupProxy.HttpsProxy { StandaloneStartupEnvironment.ProxyForLog(value) } else { "unset" }
            let bypass = startupProxy.NoProxy ?? "unset"
            let discovery = startupProxy.SystemProxy ?? "unset"
            logging.Write(RuntimeLogLevel.Debug, "network",
                "Proxy environment: HTTP_PROXY=$http HTTPS_PROXY=$https NO_PROXY=$bypass GALAXY_SYSTEM_PROXY=$discovery",
                engine: engine)
        }
        if !standalone { engine.StartPowerShellPrewarm() }
        return engine.ServerId
    }

    private func SafeSlot(process ProcessScope, value string) string {
        let redacted = process.Redaction.RedactLogText(value)
        let escaped = LaunchDiagnostic.Escape(redacted)
        return if escaped != redacted && process.Redaction.HasRegisteredMatch(escaped) {
            RedactionFilter.Marker
        } else { escaped }
    }

    private func ReportFailure(process ProcessScope, stderr TextWriter, reason string) ->
        Report(process, stderr, "S01-026", reason)

    private func Report(process ProcessScope, stderr TextWriter, id string, reason string, variant int32 = 0,
                        standalone bool = false) {
        let text = InterfaceStrings.Format(id, variant, []StringSlot{StringSlot("error", reason)})
        WriteDiagnostic(process, stderr, if standalone { "galaxy-runtime: " + text } else { text })
    }

    private func WriteDiagnostic(process ProcessScope, stderr TextWriter, text string) {
        try {
            let logging = process.Logging
            StderrDispatcher.ForWriter(stderr).WriteDiagnosticLine(text, () -> logging.Drop())
        } catch (Exception) {
            // A broken caller-owned stderr must not replace the operation's failure sentinel.
        }
    }
}
