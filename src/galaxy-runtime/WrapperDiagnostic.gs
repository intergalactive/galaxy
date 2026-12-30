package Galaxy.Runtime.Host

import Galaxy.Base
import Galaxy.Base.Concurrency
import Galaxy.Base.Configuration
import Galaxy.Base.Processes
import Galaxy.Base.Redaction
import Galaxy.Base.Strings
import Galaxy.Contracts
import Galaxy.Runtime
import Galaxy.Runtime.Core
import System
import System.IO
import System.Text
import System.Threading
import System.Threading.Tasks

internal class WrapperDiagnostic {
    internal let Id string
    private let slotName string?
    private let slotValue string
    private let variant int32
    private let launchFailure LaunchDiagnostic? = nil
    private var prepared []StringSlot = Array.Empty[StringSlot]()

    internal init(id string, slotName string? = nil, slotValue string = "", variant int32 = 0) {
        Id = id
        this.slotName = slotName
        this.slotValue = slotValue
        this.variant = variant
    }

    internal convenience init(failure LaunchDiagnostic) {
        init(failure.Id)
        launchFailure = failure
    }

    internal func Report(stderr TextWriter) int32 {
        stderr.WriteLine(Render())
        return 1
    }

    private func Render() string {
        if let failure = launchFailure { return "galaxy-runtime: " + failure.Format(SafeText) }
        let slots = if let name = slotName { []StringSlot{SafeSlot(name, slotValue)} } else { prepared }
        let text = InterfaceStrings.Format(Id, variant, slots)
        return if Id is "S01-023" or "S01-024" { text } else { "galaxy-runtime: " + text }
    }

    internal func ReportToProcess() int32 -> ReportUtf8(Console.OpenStandardError())

    internal func ReportUtf8(stream Stream) int32 {
        using let stderr = StreamWriter(stream, UTF8Encoding(false, true), 1024, true)
        return Report(stderr)
    }

    internal func ReportTo(stderr TextWriter?) int32 ->
        if stderr == nil { ReportToProcess() } else { Report(stderr) }

    internal func ReportUntil(stderr TextWriter?, clock TimeProvider, started int64, budget TimeSpan) {
        let expired = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        using let cutoff = BudgetDeadline(clock, started, budget, () -> { let _ = expired.TrySetResult() })
        try {
            cutoff.Arm()
            let _ = StartShutdownReport(stderr)
            expired.Task.GetAwaiter().GetResult()
        } catch (Exception) {
            // A deadline setup failure must not change the process exit code.
        }
    }

    internal func ReportHostTimeoutAndExit(stderr TextWriter?) {
        // The outcome is fixed. Give writable stderr a bounded handoff without running exit-time cleanup.
        try { let _ = StartShutdownReport(stderr)?.Join(WrapperProbe.HostTimeoutDiagnosticWaitMilliseconds(100)) }
        finally { StandalonePlatform.ExitImmediately(1) }
    }

    // Returns false while the writer is still blocked when the budget expires.
    internal func ReportWithin(stderr TextWriter?, clock TimeProvider, budget TimeSpan) bool {
        let settled = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
        using let cutoff = BudgetDeadline(clock, clock.GetTimestamp(), budget, () -> { let _ = settled.TrySetResult(false) })
        try {
            cutoff.Arm()
            if StartShutdownReport(stderr, () -> { let _ = settled.TrySetResult(true) }) == nil { return true }
            return settled.Task.GetAwaiter().GetResult()
        } catch (Exception) {
            // Without a deadline the handoff cannot be bounded; the exit code is still decided.
            return false
        }
    }

    private func StartShutdownReport(stderr TextWriter?, settled Action? = nil) Thread? {
        try {
            let text = Render()
            return DedicatedThreadFactory.Start("runtime-shutdown-diagnostic", ThreadStart(() -> {
                try {
                    WrapperProbe.Stage("shutdown-diagnostic")
                    if stderr == nil {
                        using let output = StreamWriter(Console.OpenStandardError(), UTF8Encoding(false, true), 1024, true)
                        output.WriteLine(text)
                    } else {
                        stderr.WriteLine(text)
                        stderr.Flush()
                    }
                } catch (Exception) {
                    // The decided exit code does not depend on stderr.
                } finally {
                    settled?.Invoke()
                }
            }))
        } catch (Exception) { return nil }
    }

    shared {
        internal func TcpBindFailure(host string, port string, reason string) WrapperDiagnostic {
            let diagnostic = WrapperDiagnostic("S01-013")
            diagnostic.prepared = []StringSlot{SafeSlot("host", host), SafeSlot("port", port), SafeSlot("error", reason)}
            return diagnostic
        }

        internal func QueueAppliedProxy(proxy string, configured string?, stderr TextWriter?) Thread? {
            try {
                let filter = RedactionFilter(TimeProvider.System)
                ProxyCredentials.FromUrl(configured)?.Register(value -> { let _ = filter.Register(value) })
                let line = filter.RedactRegistered(InterfaceStrings.Format("S01-025", 0, []StringSlot{SafeSlot("proxyUrl", proxy)}))
                return DedicatedThreadFactory.Start("runtime-startup-diagnostic", ThreadStart(() -> {
                    try {
                        if stderr != nil {
                            stderr.WriteLine(line)
                            stderr.Flush()
                        } else {
                            using let output = StreamWriter(Console.OpenStandardError(), UTF8Encoding(false, true), 1024, true)
                            output.WriteLine(line)
                        }
                    } catch (Exception) { }
                }))
            } catch (Exception) {
                return nil
            }
        }

        private func SafeSlot(name string, raw string) StringSlot -> StringSlot(name, SafeText(raw))

        private func SafeText(raw string) string {
            let value = RuntimeCore.RedactDiagnostic(RuntimeHost.Process, raw)
            let escaped = LaunchDiagnostic.Escape(value)
            return if escaped != value && RuntimeCore.HasRegisteredDiagnosticSecret(RuntimeHost.Process, escaped) {
                RedactionFilter.Marker
            } else { escaped }
        }

        internal func WorkingDirectoryFailure(path string, reason string) WrapperDiagnostic {
            let diagnostic = WrapperDiagnostic("S01-012")
            diagnostic.prepared = []StringSlot{SafeSlot("path", path), SafeSlot("error", reason)}
            return diagnostic
        }

        internal func ShutdownFailure(server bool, host bool) WrapperDiagnostic {
            let diagnostic = WrapperDiagnostic("S01-011")
            diagnostic.prepared = []StringSlot{StringSlot("boolean", if server { "true" } else { "false" }),
                StringSlot("hostSucceeded", if host { "true" } else { "false" })}
            return diagnostic
        }
    }
}

internal shared class WrapperCommand {
    internal func Run(args []string, stdout TextWriter, stderr TextWriter? = nil) int32 {
        if args.Length == 1 && args[0] == "--build-identity" {
            stdout.WriteLine(BuildIdentityFormatting.ToJson())
            return 0
        }
        let schemaInvocation = (args.Length is 1 or 2) &&
            (args[0] == "--print-schema" || args[0].StartsWith("--print-schema=", StringComparison.Ordinal))
        if !schemaInvocation { StandalonePlatform.RaiseFileLimitIfNeeded() }
        let (launch, diagnostic, configuration) = WrapperArguments.ParseWithConfiguration(args)
        if diagnostic != nil {
            return Report(diagnostic, stderr)
        }
        let plan = launch!!
        if let schema = plan.Schema {
            try {
                using let output = StandalonePlatform.OpenStdout()
                output.Write(if schema == "bundle" { ContractSchemaBundle.GetBundleBytes() }
                    else { ContractSchemaBundle.GetDocumentBytes(schema) })
                output.Flush()
                return 0
            } catch (error Exception) {
                return Report(WrapperDiagnostic("S01-020", "error", error.Message), stderr)
            }
        }

        let knobs = EnvironmentKnobRegistry.Process
        var connectionToken string?
        try { connectionToken = knobs.TakeConnectionToken() }
        catch (Exception) { return Report(WrapperDiagnostic("S01-008"), stderr) }
        let (supervisor, supervisorArgs) = SupervisorCommand()
        // Unix sockets have a short path limit; the child's private TMPDIR can be much longer.
        let pipeDirectory = if OperatingSystem.IsWindows() { nil } else { Path.GetFullPath(Path.GetTempPath()) }
        if let directory = plan.WorkingDirectory {
            try { Directory.SetCurrentDirectory(directory) }
            catch (error Exception) { return Report(WrapperDiagnostic.WorkingDirectoryFailure(directory, error.Message), stderr) }
        }
        using let clock = WrapperProbe.CreateClock()
        var signals ProcessSignals
        try { signals = WrapperProbe.InstallSignals(clock.Clock, plan.Port == nil) }
        catch (Exception) { return Report(WrapperDiagnostic("S01-021"), stderr) }
        using let installed = signals
        let parsed = configuration!!
        let (temp, startupEnvironment, settingsFailure) = WrapperStartupEnvironment.Start(parsed, stderr)
        if settingsFailure != nil {
            return Report(WrapperStartupEnvironment.Diagnostic(settingsFailure.Value), stderr)
        }
        using let startupTemp = temp!!
        let startupOverlay = startupEnvironment!!
        parsed.StartupEnvironmentOverlay = startupOverlay
        let supervisorLaunch = if supervisor == nil { nil }
            else { ContainmentLaunch.ForStandaloneSupervisor(supervisor, supervisorArgs, startupOverlay) }
        let runtime = StandaloneRuntime(RuntimeHost.Process, clock.Clock, stderr ?? Console.Error, connectionToken,
                                        ExecutionLaunchers(supervisorLaunch, unixPipeDirectory: pipeDirectory))
        connectionToken = nil
        let serverId = WrapperProbe.StartHost(runtime, parsed, knobs.ReadRuntimeProcessFileLogging())
        if serverId == 0U { return Report(WrapperDiagnostic("S01-008"), stderr) }
        WrapperProbe.HostStarted(RuntimeHost.Process, serverId, signals)
        if plan.Port != nil {
            let tcp = TcpLifetime(runtime, clock.Clock, stderr, signals)
            let failure = tcp.Run(serverId, plan, plan.Port.Value)
            return if failure == nil { 0 } else { tcp.ReportFailure(failure) }
        }
        let lifetime = StdioLifetime(runtime, clock.Clock, signals)
        let failure = lifetime.Run(serverId, plan.Framing, stderr)
        // Windows can terminate the process as soon as the Close callback returns.
        if signals.CloseCutoff != nil { startupTemp.Dispose() }
        WrapperProbe.CompleteShutdown(signals)
        return if failure == nil { 0 } else { lifetime.ReportFailure(failure, stderr) }
    }

    private func Report(diagnostic WrapperDiagnostic, stderr TextWriter?) int32 -> diagnostic.ReportTo(stderr)

    private func SupervisorCommand() (string?, []string) {
        guard let executable = Environment.ProcessPath else { return (nil, Array.Empty[string]()) }
        let arguments = if Path.GetFileNameWithoutExtension(executable).Equals("dotnet", StringComparison.OrdinalIgnoreCase) {
            []string{Path.GetFullPath(Environment.GetCommandLineArgs()[0])}
        } else { Array.Empty[string]() }
        return (executable, arguments)
    }
}
