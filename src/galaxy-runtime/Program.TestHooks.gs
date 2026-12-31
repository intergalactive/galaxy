package Galaxy.Runtime.Host

import Galaxy.Base.Configuration
import Galaxy.Base.Time
import Galaxy.Base.Concurrency
import Galaxy.Base.Protocol
import Galaxy.Runtime.Core
import System
import System.Collections.Generic
import System.Globalization
import System.IO
import System.Net
import System.Net.Sockets
import System.Runtime.InteropServices
import System.Threading
import System.Threading.Tasks

internal shared class WrapperProbe {
    private var fault string = ""
    private var startupEnvironmentSmoke string? = nil
    private var observer TcpClient?
    private var events StreamWriter?
    private var watchSignal bool
    private var idleReady bool
    private var simulatingClose int32
    private let closeArmed ManualResetEventSlim = ManualResetEventSlim(false)
    private let closeReturned ManualResetEventSlim = ManualResetEventSlim(false)
    private var disposerReady int32
    private var combinedReady int32
    private var combinedTimerReported int32
    private var finalizerReady int32
    private var outputBlocked int32
    private var fatalInputHeld int32
    private let hostPublished ManualResetEventSlim = ManualResetEventSlim(false)
    private let gate object = Object()

    internal func RunCommand(args []string) int32 {
        if args.Length == 1 {
            if args[0] == "--test-wrapper-fault=framing" { return WrapperTestHooks.Report(true) }
            if args[0] == "--test-wrapper-fault=log-level" { return WrapperTestHooks.Report(false) }
        }
        let result = WrapperCommand.Run(Configure(args), Console.Out)
        FinishObservation()
        return result
    }

    private func Configure(args []string) []string {
        let kept = List[string]()
        for arg in args {
            if arg.StartsWith("--test-wrapper-fault=", StringComparison.Ordinal) {
                fault = arg.Substring("--test-wrapper-fault=".Length)
            } else if arg is "--test-wrapper-startup-environment=cold" or "--test-wrapper-startup-environment=warm" {
                startupEnvironmentSmoke = arg
            } else if arg.StartsWith("--test-wrapper-observe=", StringComparison.Ordinal) {
                let port = int32.Parse(arg.Substring("--test-wrapper-observe=".Length), CultureInfo.InvariantCulture)
                let client = TcpClient()
                try {
                    client.Connect(IPAddress.Loopback, port)
                    let stream = client.GetStream()
                    // Do not publish stages or exit before the test has accepted this socket.
                    if stream.ReadByte() != 0 { throw IOException("Expected the test observer to acknowledge the connection.") }
                    let writer = StreamWriter(stream)
                    writer.AutoFlush = true
                    observer = client
                    events = writer
                } catch (Exception) {
                    client.Dispose()
                    rethrow
                }
            } else if arg == "--test-wrapper-watch-signal" {
                watchSignal = true
                if OperatingSystem.IsWindows() { IsolateConsole() }
            } else if arg == "--test-wrapper-idle-ready" {
                idleReady = true
            } else { kept.Add(arg) }
        }
        return kept.ToArray()
    }

    private func Fails(stage string) bool -> fault == stage
    private func CloseDuringHostShutdown() bool -> Fails("close-during-host-shutdown")
    private func LateClose() bool -> Fails("late-close")
    private func HostFinalizerHangs() bool ->
        Fails("hung-host") || Fails("hung-host-after-reply") || Fails("hung-host-after-io") ||
        Fails("hung-host-after-tcp-accept") || CloseDuringHostShutdown()
    private func HostFinalizerControlled() bool -> HostFinalizerHangs() || Fails("release-host")
    private func StderrIsFull() bool ->
        Fails("full-stderr") || Fails("full-stderr-at-cutoff") || Fails("full-stderr-after-eof")

    internal func CreateClock() RuntimeClockScope -> RuntimeClock.CreateForProcess()

    internal func InstallSignals(clock TimeProvider, boundedClose bool) ProcessSignals {
        if Fails("signals") { throw InvalidOperationException() }
        return if Object.ReferenceEquals(clock, TimeProvider.System) { ProcessSignals(clock, boundedClose) } else {
            ProcessSignals(clock, boundedClose, (completed, started, budget) -> WaitForClose(completed, clock, started, budget))
        }
    }

    private func WaitForClose(completed Task[int64], clock TimeProvider, started int64, budget TimeSpan) bool {
        let timedOut = TaskCompletionSource[TimeSpan](TaskCreationOptions.RunContinuationsAsynchronously)
        using let deadline = BudgetDeadline(clock, started, budget,
            () -> { let _ = timedOut.TrySetResult(clock.GetElapsedTime(started)) })
        deadline.Arm()
        let race = Task.WhenAny(timedOut.Task, completed)
        Stage("close-armed")
        if LateClose() { closeArmed.Set() }
        if CloseDuringHostShutdown() { StageWhenReady("close-and-reply-armed", ref combinedReady) }
        let _ = race.GetAwaiter().GetResult()
        if completed.IsCompletedSuccessfully && clock.GetElapsedTime(started, completed.Result) < budget { return true }
        let elapsed = if timedOut.Task.IsCompletedSuccessfully { timedOut.Task.Result } else { clock.GetElapsedTime(started) }
        Stage("close-expired:${elapsed.TotalMilliseconds.ToString(CultureInfo.InvariantCulture)}")
        return false
    }

    internal func CompleteShutdown(signals ProcessSignals) {
        if LateClose() {
            Stage("before-shutdown-complete")
            closeArmed.Wait()
        }
        let synthetic = Volatile.Read(in simulatingClose) != 0
        let completesCleanly = synthetic && !Fails("hung-session") && !CloseDuringHostShutdown()
        if completesCleanly { Stage("shutdown-complete") }
        signals.CompleteShutdown()
        // The synthetic callback must be observable before the child exits.
        if synthetic { closeReturned.Wait() }
        if CloseDuringHostShutdown() { Stage("startup-temp-cleaned") }
        if completesCleanly { FinishObservation(waitForPeer: true) }
    }

    private func FinishObservation(waitForPeer bool = false) {
        using let client = observer
        if client == nil { return }
        // A half-closed TcpClient refuses GetStream(), so take the stream first.
        let stream = client.GetStream()
        lock gate {
            // Send EOF after the last stage instead of letting process teardown reset the socket.
            client.Client.Shutdown(SocketShutdown.Send)
            events = nil
        }
        if waitForPeer && stream.ReadByte() != -1 {
            throw IOException("Expected EOF from the test observer.")
        }
        observer = nil
    }

    internal func ResolveStartupEnvironment(configuration LaunchConfiguration, tempDirectory string) StartupEnvironmentChanges? ->
        if Fails("startup-environment") { nil } else { WrapperStartupEnvironment.Resolve(configuration, tempDirectory) }

    internal func StartHost(runtime StandaloneRuntime, launch LaunchConfiguration, fileLogging bool) uint32 {
        if Fails("host-start") { return 0U }
        // The wrapper has already read the inherited logging knob.
        if startupEnvironmentSmoke == "--test-wrapper-startup-environment=warm" {
            StartupEnvironmentSmoke.WarmCache()
        }
        return runtime.HostStartParsed(launch, fileLogging)
    }

    internal func OpenConnection(runtime StandaloneRuntime, serverId uint32, framing FramingKind,
                                 deliver Action[ReadOnlyMemory[uint8]], replyFlushed Action[int64],
                                 inputEnded Action, completed Action, finalFrameLost Action) uint32 ->
        if Fails("connection-open") { 0U } else {
            runtime.ConnectionOpenTracked(serverId, framing, deliver, replyFlushed, inputEnded, completed, finalFrameLost)
        }

    internal func BeforeRead() {
        if Fails("worker") { throw InvalidOperationException() }
        if Fails("hung-host-after-io") { throw IOException("injected read failure") }
        if Fails("read-full-stderr") {
            FillStderrPipe()
            Stage("stdio-stderr-full")
        }
        if Fails("read") || Fails("read-full-stderr") { throw IOException("injected read failure") }
    }

    internal func BeforeFirstRead() {
        if watchSignal { Stage("reader-ready") }
        if idleReady {
            Console.Error.WriteLine("idle-reader-ready")
            Console.Error.Flush()
        }
    }

    internal func BeforeWrite() {
        if Fails("output") { throw IOException("injected write failure") }
        if Fails("blocked-output") && Interlocked.Exchange(ref outputBlocked, 1) == 0 {
            Stage("output-blocked")
            AwaitObserverRelease()
        }
    }

    internal func InputEnded() {
        if Fails("tcp-write-stall") { Stage("input-ended") }
        if !Fails("blocked-output") { return }
        Stage("input-ended")
        // Hold the first end, a fatal fault, after its flush deadline is armed and before its final frame is queued.
        if Interlocked.Exchange(ref fatalInputHeld, 1) == 0 { AwaitObserverRelease() }
    }

    internal func WriteInputAsync(runtime StandaloneRuntime, connectionId uint32, bytes ReadOnlyMemory[uint8]) Task[bool] ->
        if Fails("connection-write") { Task.FromResult(false) } else { runtime.ConnectionWriteAsync(connectionId, bytes) }

    internal async func CloseConnectionAsync(runtime StandaloneRuntime, connectionId uint32, interval uint32, clock TimeProvider) Task[bool] {
        if Fails("connection-close") || Fails("hung-host-after-reply") || Fails("full-stderr-at-cutoff") {
            let delay = Task.Delay(TimeSpan.FromMilliseconds(interval), clock)
            Stage("connection-close")
            await delay.ConfigureAwait(false)
            if Fails("connection-close") { return false }
        }
        return await runtime.ConnectionCloseAndWaitAsync(connectionId, interval).ConfigureAwait(false)
    }

    internal func ServerShutdownArmed() {
        if Fails("hung-session") { StageWhenReady("dispose", ref disposerReady) }
    }

    internal func CloseAndReplyArmed() {
        if CloseDuringHostShutdown() && Interlocked.Exchange(ref combinedTimerReported, 1) == 0 {
            StageWhenReady("close-and-reply-armed", ref combinedReady)
        }
    }

    internal func HostShutdownWaitStarted() {
        if HostFinalizerControlled() { StageWhenReady("host-shutdown", ref finalizerReady) }
        if StderrIsFull() { StageWhenReady("stderr-full", ref finalizerReady) }
    }

    // The test watchdog bounds writable-stderr assertions without racing the production handoff window.
    internal func HostTimeoutDiagnosticWaitMilliseconds(bound int32) int32 ->
        if events != nil && HostFinalizerControlled() { Timeout.Infinite } else { bound }

    // The worker and its supervising wait can reach their checkpoints in either order.
    private func StageWhenReady(stage string, ref ready int32) {
        if Interlocked.Increment(ref ready) == 2 { Stage(stage) }
    }

    internal func BeforeHostCompletionObservation() {
        if !Fails("release-host") { return }
        hostPublished.Wait()
        AwaitObserverRelease()
    }

    internal func FinalizeHostAsync(runtime StandaloneRuntime, serverId uint32, completed Action[bool]) Task[bool] {
        if Fails("tcp-broken-stdout") {
            Stage("tcp-before-host-finalize")
            AwaitObserverRelease()
        }
        if HostFinalizerHangs() {
            StageWhenReady("host-shutdown", ref finalizerReady)
            return TaskCompletionSource[bool]().Task
        }
        if Fails("release-host") {
            StageWhenReady("host-shutdown", ref finalizerReady)
            AwaitObserverRelease()
            return runtime.HostShutdownAsync(serverId, succeeded -> {
                completed(succeeded)
                Stage("host-shutdown-published")
                hostPublished.Set()
            })
        }
        if StderrIsFull() {
            FillStderrPipe()
            StageWhenReady("stderr-full", ref finalizerReady)
            if Fails("full-stderr") {
                completed(false)
                return Task.FromResult(false)
            }
            return TaskCompletionSource[bool]().Task
        }
        return runtime.HostShutdownAsync(serverId, completed)
    }

    private func FillStderrPipe() {
        // Linux reports POLLOUT for a free pipe buffer. The fixture is the only
        // writer at this point, and the parent does not read until exit.
        var pipe = LinuxPollFd{Descriptor: 2, Events: 4} // POLLOUT
        let page = [Environment.SystemPageSize]uint8
        using let output = Console.OpenStandardError()
        while true {
            let ready = LinuxPoll(ref pipe, nuint(1), 0)
            if ready == 0 { return }
            if ready != 1 || pipe.ReturnedEvents != pipe.Events { throw IOException("Expected writable stderr pipe.") }
            output.Write(page)
        }
    }

    internal func Stage(stage string) {
        lock gate { events?.WriteLine(stage) }
    }

    internal func BeforeTcpReadiness(port int32) {
        if !Fails("tcp-broken-stdout") { return }
        Stage("tcp-before-readiness")
        Stage(port.ToString(CultureInfo.InvariantCulture))
        AwaitObserverRelease()
    }

    private func AwaitObserverRelease() {
        if observer!!.GetStream().ReadByte() != 1 { throw IOException("Expected the test observer to release the checkpoint.") }
    }

    internal func TcpCheckpoint(stage string) {
        if stage == "tcp-accept" && Fails("tcp-accept-full-stderr") {
            FillStderrPipe()
            Stage("tcp-stderr-full")
            throw IOException("injected tcp-accept failure")
        }
        if Fails(stage) || (stage == "tcp-accept" && Fails("hung-host-after-tcp-accept")) {
            throw IOException("injected " + stage + " failure")
        }
    }

    internal func TcpConnectionCheckpoint(stage string, id int64) {
        if Fails("tcp-peer-reset") {
            if id == 1L && stage == "tcp-disconnected" { Stage("tcp-disconnected") }
            if id == 2L && stage == "tcp-open" { throw IOException("injected open failure") }
        }
        if id == 1L && Fails("tcp-full-stderr") && stage == "tcp-read" {
            FillStderrPipe()
            Stage("tcp-stderr-full")
            throw IOException("injected read failure")
        }
        if id == 1L && Fails("tcp-peer-faults") && stage == "tcp-open" {
            throw IOException("injected open failure")
        }
        if id == 2L && Fails("tcp-peer-faults") && stage == "tcp-read" {
            throw IOException("injected read failure")
        }
    }

    internal func TcpSendAsync(socket Socket, id int64, bytes ReadOnlyMemory[uint8], token CancellationToken) ValueTask[int32] {
        if id == 3L && Fails("tcp-peer-faults") { return ValueTask[int32](0) }
        if id == 1L && Fails("blocked-output") { BeforeWrite() }
        if id == 1L && Fails("tcp-write-stall") {
            return ValueTask[int32](StallTcpSendAsync(token))
        }
        return socket.SendAsync(if Fails("tcp-split") { bytes.Slice(0, Math.Min(bytes.Length, 7)) } else { bytes },
            SocketFlags.None, token)
    }

    private async func StallTcpSendAsync(token CancellationToken) Task[int32] {
        let pending = Task.Delay(Timeout.InfiniteTimeSpan, token)
        Stage("tcp-send-pending")
        await pending.ConfigureAwait(false)
        return 0
    }

    internal func HostStarted(process ProcessScope, serverId uint32, signals ProcessSignals) {
        if startupEnvironmentSmoke != nil { StartupEnvironmentSmoke.Run(process, serverId) }
        if events == nil { return }
        let key = "GALAXY_CONNECTION_TOKEN"
        let clean = Environment.GetEnvironmentVariable(key) == nil &&
            (OperatingSystem.IsWindows() || (if OperatingSystem.IsMacOS() { MacGetEnv(key) } else { LinuxGetEnv(key) }) == nint(0))
        Stage(if clean { "token-removed" } else { "token-present" })
        if Fails("hung-session") || Fails("count-dispose") {
            StandaloneRuntimeProbe.SeedSession(process, serverId, token -> {
                if !Fails("hung-session") {
                    Stage("dispose")
                    return Task.CompletedTask
                }
                let completion = TaskCompletionSource()
                let _ = token.UnsafeRegister((_) -> {
                    if Volatile.Read(in simulatingClose) == 0 { Stage("dispose-cancelled") }
                }, nil)
                StageWhenReady("dispose", ref disposerReady)
                return completion.Task
            })
        }
        if watchSignal || CloseDuringHostShutdown() || LateClose() {
            let _ = DedicatedThreadFactory.Start("test-signal-observer", ThreadStart(() -> ObserveSignal(signals)))
        }
    }

    private func ObserveSignal(signals ProcessSignals) {
        if OperatingSystem.IsWindows() || CloseDuringHostShutdown() || LateClose() {
            let input = observer!!.GetStream()
            let kind = input.ReadByte()
            if kind == 2 {
                // GenerateConsoleCtrlEvent supports only Ctrl-C and Ctrl-Break.
                Volatile.Write(ref simulatingClose, 1)
                try {
                    let handled = if OperatingSystem.IsWindows() { ProcessSignals.DispatchConsoleSignal(2U) }
                                  else { signals.RequestConsoleSignal(2U) }
                    if handled == 1 { Stage("close-returned") }
                } finally {
                    closeReturned.Set()
                }
                return
            }
            if kind == 1 && OperatingSystem.IsWindows() && GenerateConsoleCtrlEvent(1U, 0U) == 0 { Stage("ctrl-break-failed") }
        }
        while !signals.Requested { let _ = Thread.Yield() }
        Stage("signal")
    }

    private func IsolateConsole() {
        let input = GetStdHandle(-10)
        let output = GetStdHandle(-11)
        let error = GetStdHandle(-12)
        let _ = FreeConsole()
        if AllocConsole() == 0 || SetStdHandle(-10, input) == 0 ||
            SetStdHandle(-11, output) == 0 || SetStdHandle(-12, error) == 0 {
            throw InvalidOperationException("Could not isolate the test console.")
        }
    }

    @DllImport("kernel32.dll")
    private func GetStdHandle(kind int32) nint;
    @DllImport("kernel32.dll")
    private func SetStdHandle(kind int32, handle nint) int32;
    @DllImport("kernel32.dll")
    private func FreeConsole() int32;
    @DllImport("kernel32.dll")
    private func AllocConsole() int32;
    @DllImport("kernel32.dll")
    private func GenerateConsoleCtrlEvent(kind uint32, group uint32) int32;
    @DllImport("libc", EntryPoint: "getenv")
    private func LinuxGetEnv(name string) nint;
    @StructLayout(LayoutKind.Sequential)
    private struct LinuxPollFd {
        internal var Descriptor int32
        internal var Events int16
        internal var ReturnedEvents int16
    }

    @DllImport("libc", EntryPoint: "poll")
    private func LinuxPoll(ref pipe LinuxPollFd, count nuint, timeout int32) int32;
    @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "getenv")
    private func MacGetEnv(name string) nint;
}

internal shared class WrapperTestHooks {
    internal func Report(framing bool) int32 {
        using let clockScope = RuntimeClock.CreateForProcess()
        var observed = ""
        if clockScope.IsHooked {
            // Check after subscribing so an early advance cannot be missed.
            let clock = (clockScope.Clock as ManualTimeProvider)!!
            let deadline = DateTimeOffset.UnixEpoch.AddSeconds(1).UtcTicks
            let ready = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
            using let subscription = clock.SubscribeAdvance(ticks -> {
                if ticks >= deadline { let _ = ready.TrySetResult() }
            })
            if clock.GetUtcNow().UtcTicks < deadline {
                ready.Task.GetAwaiter().GetResult()
            }
            observed = " at virtual second " + clock.GetUtcNow().ToUnixTimeSeconds().ToString(CultureInfo.InvariantCulture)
        }
        let diagnostic = if framing { WrapperArguments.InvalidFraming("injected\\framing" + observed) }
            else { WrapperArguments.InvalidLogLevel("injected\nlog-level" + observed) }
        return diagnostic.ReportToProcess()
    }
}
