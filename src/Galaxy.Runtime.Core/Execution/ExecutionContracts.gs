package Galaxy.Runtime.Core

import Galaxy.Base.Processes
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.IO
import System.Threading
import System.Threading.Tasks

public enum ExecutionPlacement { Workspace, Host }

public sealed class ExecutionTargetDescriptor {
    public let Kind string
    public let Engine string?
    public let Container string?
    public let User string?
    public let Workdir string?
    public let Env ImmutableDictionary[string, string]?

    public init(kind string = "local", engine string? = nil, container string? = nil, user string? = nil,
                workdir string? = nil, env IEnumerable[KeyValuePair[string, string]]? = nil) {
        ArgumentException.ThrowIfNullOrEmpty(kind)
        if kind == "container" {
            ArgumentException.ThrowIfNullOrEmpty(engine)
            ArgumentException.ThrowIfNullOrEmpty(container)
            ArgumentException.ThrowIfNullOrEmpty(workdir)
        } else if kind == "local" && (engine != nil || container != nil || user != nil || workdir != nil || env != nil) {
            throw ArgumentException("Local execution does not accept container settings.")
        }
        Kind = kind
        Engine = engine
        Container = container
        User = user
        Workdir = workdir
        Env = if env == nil { nil } else { env.ToImmutableDictionary(StringComparer.Ordinal) }
    }

    shared {
        public let Local ExecutionTargetDescriptor = ExecutionTargetDescriptor()
    }
}

public sealed class ExecutionSpawn {
    public let Argv ImmutableArray[string]
    public let Cwd string
    public let Environment ImmutableArray[KeyValuePair[string, string]]
    public let Terminal ExecutionTerminal?
    public let Detached bool
    public let Shell bool
    internal let Clock TimeProvider?

    public convenience init(argv IEnumerable[string], cwd string, environment IEnumerable[KeyValuePair[string, string]],
                            terminal ExecutionTerminal? = nil, detached bool = false) {
        init(argv, cwd, environment, terminal, detached, false)
    }

    private init(argv IEnumerable[string], cwd string, environment IEnumerable[KeyValuePair[string, string]],
                 terminal ExecutionTerminal?, detached bool, shell bool, clock TimeProvider? = nil) {
        Argv = ImmutableArray.CreateRange(argv)
        ArgumentException.ThrowIfNullOrEmpty(cwd)
        if Argv.IsEmpty { throw ArgumentException("Process argv must include an executable.", nameof(argv)) }
        ArgumentException.ThrowIfNullOrEmpty(Argv[0])
        if cwd.Contains('\0') { throw ArgumentException("Process cwd cannot contain NUL.", nameof(cwd)) }
        for argument in Argv {
            ArgumentNullException.ThrowIfNull(argument)
            if argument.Contains('\0') { throw ArgumentException("Process argv cannot contain NUL.", nameof(argv)) }
        }
        Cwd = cwd
        Environment = ImmutableArray.CreateRange(environment)
        let names = HashSet[string](StringComparer.Ordinal)
        for entry in Environment {
            ArgumentException.ThrowIfNullOrEmpty(entry.Key)
            ArgumentNullException.ThrowIfNull(entry.Value)
            if entry.Key.Contains('=') || entry.Key.Contains('\0') || entry.Value.Contains('\0') || !names.Add(entry.Key) {
                throw ArgumentException("Process environment has an invalid or repeated entry.", nameof(environment))
            }
        }
        Terminal = terminal
        Detached = detached
        Shell = shell
        Clock = clock
    }

    shared {
        internal func ForShell(argv IEnumerable[string], cwd string,
                               environment IEnumerable[KeyValuePair[string, string]], clock TimeProvider? = nil) ExecutionSpawn ->
            ExecutionSpawn(argv, cwd, environment, nil, false, true, clock)
    }
}

public sealed class ExecutionTerminal {
    public let Columns int32
    public let Rows int32

    public init(columns int32, rows int32) {
        ArgumentOutOfRangeException.ThrowIfNegativeOrZero(columns)
        ArgumentOutOfRangeException.ThrowIfNegativeOrZero(rows)
        Columns = columns
        Rows = rows
    }
}

public interface IExecutionProcess : IAsyncDisposable {
    prop ProcessId int32? { get -> nil }
    // Terminal launchers may merge stdout and stderr. Disposal confirms tree cleanup.
    prop StandardInput Stream { get; }
    prop StandardOutput Stream { get; }
    prop StandardError Stream { get; }
    func WaitForExitAsync(token CancellationToken) Task[int32];
    func KillTreeAsync() Task;
}

public sealed class ExecutionLaunchers {
    internal let Supervisor ContainmentLaunch?
    internal let Terminal Func[ExecutionSpawn, CancellationToken, Task[IExecutionProcess]]?
    internal let Detached Func[ExecutionSpawn, CancellationToken, Task[IExecutionProcess]]?
    internal let UnixPipeDirectory string?

    public init(supervisor ContainmentLaunch? = nil,
                terminal Func[ExecutionSpawn, CancellationToken, Task[IExecutionProcess]]? = nil,
                detached Func[ExecutionSpawn, CancellationToken, Task[IExecutionProcess]]? = nil,
                unixPipeDirectory string? = nil) {
        Supervisor = supervisor
        Terminal = terminal
        Detached = detached
        UnixPipeDirectory = unixPipeDirectory
    }
}

public enum WorkspaceEntryKind { File, Directory, Link, Pipe, Socket, Device, Other }

public sealed class WorkspaceStat {
    public let Kind WorkspaceEntryKind
    public let Length int64?
    public let LastWriteUtc DateTimeOffset
    // Optional trusted count for this exact stat snapshot, supplied by the selected target.
    public let LineCount int32?
    internal let PermissionMode UnixFileMode?

    public convenience init(kind WorkspaceEntryKind, length int64?, lastWriteUtc DateTimeOffset) {
        init(kind, length, lastWriteUtc, nil)
    }

    public convenience init(kind WorkspaceEntryKind, length int64?, lastWriteUtc DateTimeOffset, lineCount int32?) {
        init(kind, length, lastWriteUtc, lineCount, nil)
    }

    internal init(kind WorkspaceEntryKind, length int64?, lastWriteUtc DateTimeOffset, lineCount int32?,
                  permissionMode UnixFileMode?) {
        Kind = kind
        Length = length
        LastWriteUtc = lastWriteUtc
        LineCount = lineCount
        PermissionMode = permissionMode
    }
}

// Paths use the selected target's syntax. Mutating operations require the caller's write gate.
// The caller owns returned streams and must dispose them.
public interface IWorkspaceFiles {
    func StatAsync(path string, token CancellationToken) ValueTask[WorkspaceStat?];
    func OpenReadAsync(path string, token CancellationToken) ValueTask[Stream];
    // Overwrite truncates an existing entry in place; without overwrite, creation is exclusive.
    func OpenWriteAsync(path string, overwrite bool, token CancellationToken) ValueTask[Stream];
    // Returns direct child names, not host paths.
    func ListAsync(path string, token CancellationToken) ValueTask[IReadOnlyList[string]];
    // Directory moves require an absent destination; overwrite applies to file entries.
    // A same-directory file rename publishes the new name atomically.
    func RenameAsync(source string, destination string, overwrite bool, token CancellationToken) ValueTask;
    func DeleteAsync(path string, token CancellationToken) ValueTask;
    func ReadLinkAsync(path string, token CancellationToken) ValueTask[string?];
    func RealPathAsync(path string, token CancellationToken) ValueTask[string];
    // Opaque, comparable within the target; nil means the file is absent.
    func ProbeChangeAsync(path string, token CancellationToken) ValueTask[string?];
}

internal data class PrivateFile(NativePath string, Stream Stream)

// Returns the resolved path used for exclusive owner-only creation (mode 0600 or an owner-only DACL).
internal interface IPrivateFileCreation {
    func CreatePrivateAsync(path string, token CancellationToken) ValueTask[PrivateFile];
}

public interface IWorkspaceLocalPaths {
    // Nil means network or device syntax was rejected before traversing it. Missing entries still throw.
    func RealPathWithoutNetworkAsync(path string, token CancellationToken) ValueTask[string?];
}

public interface IWorkspaceNoFollowReads {
    // Nil for absent, linked or nonregular entries. Never fall back to a following open.
    func OpenRegularReadNoFollowAsync(path string, token CancellationToken) ValueTask[Stream?];
}

internal sealed class WorkspaceNetworkPathException : IOException {}

public shared class WindowsWorkspacePath {
    public func Comparable(path string) string {
        let full = path.Replace('/', '\\')
        if full.Length >= 7 && full.StartsWith("\\\\?\\", StringComparison.Ordinal) &&
            char.IsAsciiLetter(full[4]) && full[5] == ':' && full[6] == '\\' {
            return full.Substring(4)
        }
        return full
    }

    public func IsNetworkOrDevice(path string) bool ->
        Comparable(path).StartsWith("\\\\", StringComparison.Ordinal)
}
