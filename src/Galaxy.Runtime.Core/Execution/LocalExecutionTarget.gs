package Galaxy.Runtime.Core

import Galaxy.Base.Processes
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
        let cwd = LocalWorkspaceFiles.Instance.ResolveWorkingDirectory(request.Cwd, token)
        let driver = ContainmentLaunch(request.Argv[0], arguments, cwd, environment)
        let process = await ProcessContainment.StartAsync(driver, supervisor, token, launchers.UnixPipeDirectory).ConfigureAwait(false)
        return ContainedExecutionProcess(process)
    }
}

internal sealed class ContainedExecutionProcess(process ProcessContainment) : IExecutionProcess {
    private let gate SemaphoreSlim = SemaphoreSlim(1)
    private var exitCode int32?
    private var closed bool

    public prop StandardInput Stream -> process.StandardInput
    public prop StandardOutput Stream -> process.StandardOutput
    public prop StandardError Stream -> process.StandardError

    public async func WaitForExitAsync(token CancellationToken) Task[int32] {
        for {
            await gate.WaitAsync(token).ConfigureAwait(false)
            try {
                if let code = exitCode { return code }
                ObjectDisposedException.ThrowIf(closed, this)
                exitCode = await process.TryGetExitCodeAsync(token).ConfigureAwait(false)
                if let code = exitCode { return code }
            } finally { let _ = gate.Release() }
            await Task.Delay(20, token).ConfigureAwait(false)
        }
    }

    public async func KillTreeAsync() Task {
        await gate.WaitAsync().ConfigureAwait(false)
        try {
            if !closed {
                await process.TerminateAsync(TimeSpan.Zero).ConfigureAwait(false)
            }
        } finally { let _ = gate.Release() }
    }

    public async func DisposeAsync() ValueTask {
        await gate.WaitAsync().ConfigureAwait(false)
        try {
            if closed { return }
            closed = true
            await process.DisposeAsync(TimeSpan.Zero).ConfigureAwait(false)
        } finally { let _ = gate.Release() }
    }
}
