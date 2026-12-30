package Galaxy.Base.Tools

import System.Threading
import System.Threading.Tasks

// The session's rewind manager stages a tool-path write; the file-effect driver settles it (04 §14.3).
internal interface IFileChangeCapture[TFiles] {
    // Returns nil when nothing is captured; faults never change the tool result.
    func StageAsync(path string, files TFiles, token CancellationToken) Task[IFileCaptureLease?];
}

// Exactly one settlement takes effect; later calls are ignored.
internal interface IFileCaptureLease {
    func ReleaseUnchanged();
    func Skip(reason string);
    func RecordVerifiedAsync(expected []uint8) Task;
}
