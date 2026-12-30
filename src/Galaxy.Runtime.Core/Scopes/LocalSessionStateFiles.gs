package Galaxy.Runtime.Core

import Galaxy.Base.Configuration
import System
import System.IO
import System.Threading
import System.Threading.Tasks

// Local session-state access is separate from the host's SessionFs RPC effects.
internal sealed class LocalSessionStateFiles(root string, execution ExecutionRouter) {
    internal var BeforeReadForTest Action[string]? = nil

    internal func Context(id string) LocalSessionContext {
        if !SessionId.IsValid(id) { throw ArgumentException("Invalid local session ID.", nameof(id)) }
        return LocalSessionContext(Path.Combine(root, id),
            if OperatingSystem.IsWindows() { SessionPathStyle.Windows } else { SessionPathStyle.Posix })
    }

    internal func EnsureDirectory(context LocalSessionContext) {
        let _ = PersistenceLayout.CreatePrivateDirectory(context.StatePath)
    }

    internal func StatAsync(id string, token CancellationToken) ValueTask[WorkspaceStat?] {
        let path = Context(id).StatePath
        BeforeReadForTest?.Invoke(path)
        return execution.Bind(ExecutionPlacement.Host).Files().StatAsync(path, token)
    }

    internal func OpenTranscriptAsync(id string, token CancellationToken) ValueTask[Stream] {
        let path = Path.Combine(Context(id).StatePath, PersistenceLayout.SessionEvents)
        BeforeReadForTest?.Invoke(path)
        return execution.Bind(ExecutionPlacement.Host).Files().OpenReadAsync(path, token)
    }
}
