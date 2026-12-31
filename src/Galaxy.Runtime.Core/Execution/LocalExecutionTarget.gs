package Galaxy.Runtime.Core

import Galaxy.Base.Processes
import Galaxy.Base.Strings
import System
import System.Collections.Generic
import System.IO
import System.Threading
import System.Threading.Tasks

internal sealed class LocalExecutionTarget : IExecutionTarget {
    public prop Kind string -> "local"
    public prop FeatureId string -> "local-execution"
    public func Files(descriptor ExecutionTargetDescriptor) IWorkspaceFiles -> LocalWorkspaceFiles.Instance

    public async func SpawnAsync(descriptor ExecutionTargetDescriptor, request ExecutionSpawn,
                                 launchers ExecutionLaunchers, token CancellationToken) Task[IExecutionProcess] {
        token.ThrowIfCancellationRequested()
        if !Path.IsPathFullyQualified(request.Cwd) || !Path.IsPathFullyQualified(request.Argv[0]) {
            throw ArgumentException("Local process execution requires an absolute executable and working directory.")
        }
        if OperatingSystem.IsWindows() {
            let names = HashSet[string](StringComparer.OrdinalIgnoreCase)
            for entry in request.Environment {
                if !names.Add(entry.Key) { throw ArgumentException("Process environment has a repeated Windows entry.") }
            }
        }
        if request.Detached {
            let launch = launchers.Detached ?? throw PlatformNotSupportedException("No detached execution supervisor is installed.")
            return await launch.Invoke(request, token).ConfigureAwait(false)
        }
        if request.Terminal != nil {
            let launch = launchers.Terminal ?? throw PlatformNotSupportedException("No pseudoterminal launcher is installed.")
            return await launch.Invoke(request, token).ConfigureAwait(false)
        }
        let supervisor = launchers.Supervisor ?? throw PlatformNotSupportedException("No containment supervisor invocation is configured.")
        let environment = List[KeyValuePair[string, string?]](request.Environment.Length)
        for entry in request.Environment { environment.Add(KeyValuePair[string, string?](entry.Key, entry.Value)) }
        let arguments = request.Argv.RemoveAt(0)
        var cwd string
        try {
            cwd = LocalWorkspaceFiles.Instance.ResolveWorkingDirectory(request.Cwd, token)
        } catch (IOException) {
            if request.Shell && !Directory.Exists(request.Cwd) { throw MissingShellDirectory(request.Cwd) }
            rethrow
        }
        if request.Shell && !Directory.Exists(cwd) { throw MissingShellDirectory(request.Cwd) }
        let driver = ContainmentLaunch(request.Argv[0], arguments, cwd, environment, request.Shell)
        let process = await ProcessContainment.StartAsync(driver, supervisor, token, launchers.UnixPipeDirectory).ConfigureAwait(false)
        return ContainedExecutionProcess(process, request.Clock, nullInput: request.Shell)
    }

    private func MissingShellDirectory(path string) DirectoryNotFoundException ->
        DirectoryNotFoundException(InterfaceStrings.Format(StringKeys.S08_183, []StringSlot{StringSlot("cwd", path)}))
}

internal sealed class ExecutionDrainUnconfirmedException(cause Exception) : IOException(cause.Message, cause)

internal sealed class ContainedExecutionProcess(process ProcessContainment, clock TimeProvider? = nil,
                                                 nullInput bool = false) : IExecutionProcess {
    private let gate SemaphoreSlim = SemaphoreSlim(1)
    private let observations CancellationTokenSource = CancellationTokenSource()
    private var exitCode int32?
    private var closed bool
    private var disposal Task?
    private var forceOnRetry bool
    private let time TimeProvider = clock ?? TimeProvider.System

    public prop ProcessId int32? -> process.RootPid
    public prop StandardInput Stream -> if nullInput { Stream.Null } else { process.StandardInput }
    public prop StandardOutput Stream -> process.StandardOutput
    public prop StandardError Stream -> process.StandardError

    public async func WaitForExitAsync(token CancellationToken) Task[int32] {
        using let lifetime = CancellationTokenSource.CreateLinkedTokenSource(token, observations.Token)
        for {
            await gate.WaitAsync(lifetime.Token).ConfigureAwait(false)
            try {
                if let code = exitCode { return code }
                ObjectDisposedException.ThrowIf(closed, this)
                exitCode = await ObserveExitAsync(lifetime.Token).ConfigureAwait(false)
                if let code = exitCode { return code }
            } finally { let _ = gate.Release() }
            await Task.Delay(TimeSpan.FromMilliseconds(20), time, lifetime.Token).ConfigureAwait(false)
        }
    }

    private async func ObserveExitAsync(token CancellationToken) Task[int32?] {
        using let timeout = CancellationTokenSource(TimeSpan.FromSeconds(5), time)
        using let deadline = CancellationTokenSource.CreateLinkedTokenSource(token, timeout.Token)
        try {
            return await process.TryGetExitCodeAsync(deadline.Token).ConfigureAwait(false)
        } catch (error OperationCanceledException) {
            if token.IsCancellationRequested { rethrow }
            throw TimeoutException("The containment supervisor did not answer the exit query.", error)
        }
    }

    public async func KillTreeAsync() Task {
        await gate.WaitAsync().ConfigureAwait(false)
        try {
            if !closed {
                await TerminateAsync().ConfigureAwait(false)
            }
        } finally { let _ = gate.Release() }
    }

    public async func DisposeAsync() ValueTask {
        observations.Cancel()
        await gate.WaitAsync().ConfigureAwait(false)
        try {
            if !closed {
                if nullInput { await TerminateAsync().ConfigureAwait(false) }
                closed = true
                // ProcessContainment disposal is one-shot. Reobserve its result on subsequent calls.
                disposal = process.DisposeAsync(TimeSpan.Zero).AsTask()
            }
            await disposal!!.ConfigureAwait(false)
        } finally { let _ = gate.Release() }
    }

    private async func TerminateAsync() Task {
        let grace = if nullInput && !forceOnRetry { TimeSpan.FromSeconds(5) } else { TimeSpan.Zero }
        try { await process.TerminateAsync(grace, time).ConfigureAwait(false) }
        catch (error TimeoutException) when nullInput {
            forceOnRetry = true
            throw ExecutionDrainUnconfirmedException(error)
        }
    }
}
