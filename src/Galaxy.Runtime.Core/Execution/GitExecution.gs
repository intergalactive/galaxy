package Galaxy.Runtime.Core

import Galaxy.Base.Configuration
import Galaxy.Base.Processes
import System
import System.Collections.Generic
import System.IO
import System.Threading
import System.Threading.Tasks

internal shared class GitExecution {
    // Both paths belong to the selected target. The owner provisions a private empty hooks
    // directory outside the workspace and keeps it reserved for the runner's lifetime.
    internal func Bind(target BoundExecutionTarget, executable string, hooksDirectory string,
                       knobs EnvironmentKnobRegistry, clock TimeProvider) GitRunner ->
        GitRunner(executable, hooksDirectory, knobs, (argv, cwd, env, token) ->
            SpawnAsync(target, hooksDirectory, argv, cwd, env, token), clock)

    private async func SpawnAsync(target BoundExecutionTarget, hooksDirectory string, argv IEnumerable[string],
                                  cwd string, env IEnumerable[KeyValuePair[string, string]],
                                  token CancellationToken) Task[IGitProcess] {
        let files = target.Files()
        let directory = await files.StatAsync(hooksDirectory, token).ConfigureAwait(false)
        if directory?.Kind != WorkspaceEntryKind.Directory ||
           (await files.ListAsync(hooksDirectory, token).ConfigureAwait(false)).Count != 0 {
            throw IOException("Git requires a private empty hooks directory.")
        }
        let process = await target.SpawnAsync(ExecutionSpawn(argv, cwd, env), token).ConfigureAwait(false)
        return GitExecutionProcess(process)
    }
}

internal sealed class GitExecutionProcess(process IExecutionProcess) : IGitProcess {
    public prop StandardInput Stream -> process.StandardInput
    public prop StandardOutput Stream -> process.StandardOutput
    public prop StandardError Stream -> process.StandardError
    public func WaitForExitAsync(token CancellationToken) Task[int32] -> process.WaitForExitAsync(token)
    public func DisposeAsync() ValueTask -> process.DisposeAsync()
}
