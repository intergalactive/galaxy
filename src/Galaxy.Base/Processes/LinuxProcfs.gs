package Galaxy.Base.Processes

import System
import System.IO

internal shared class LinuxProcfs {
    // On Unix, .NET uses the raw errno as the HResult for unmapped I/O errors.
    private const NoSuchFile int32 = 2 // ENOENT
    private const NoSuchProcess int32 = 3 // ESRCH

    internal func IsDisappearance(error IOException) bool ->
        error is FileNotFoundException or DirectoryNotFoundException ||
        error.HResult == NoSuchFile || error.HResult == NoSuchProcess

    internal func ReadText(path string, read Func[string, string]? = nil) string? {
        try {
            return if read == nil { File.ReadAllText(path) } else { read(path) }
        } catch (error IOException) when IsDisappearance(error) {
            return nil
        }
    }

    internal func ReadThreadChildren(thread string) string? {
        try {
            return File.ReadAllText("$thread/children")
        } catch (error IOException) when error.HResult == NoSuchProcess || error is DirectoryNotFoundException ||
            (IsDisappearance(error) && !Directory.Exists(thread)) {
            return nil
        }
    }
}
