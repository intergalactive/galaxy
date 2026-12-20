package Galaxy.Base.IO

import System
import System.Collections.Generic
import System.Diagnostics
import System.Globalization
import System.IO
import System.Runtime.InteropServices
import System.Text.RegularExpressions
import System.Threading

internal class ProcessLogFiles {
    internal const SegmentBytes int32 = 10 * 1024 * 1024
    private const Archives int32 = 4
    private let gate object = Object()
    private let clock TimeProvider
    private let directory string
    private let lockDelay Action[TimeSpan]
    private let inheritedPath string?
    internal let ActivePath string
    internal prop DirectoryPath string -> directory

    internal init(dataDirectory string, logDirectory string?, inheritedPath string?, clock TimeProvider,
                  lockDelay Action[TimeSpan]? = nil) {
        if !Directory.Exists(dataDirectory) {
            throw DirectoryNotFoundException()
        }
        this.clock = clock
        this.inheritedPath = inheritedPath
        this.lockDelay = lockDelay ?? WaitForDirectoryLock
        directory = Path.TrimEndingDirectorySeparator(Path.GetFullPath(
            if string.IsNullOrEmpty(logDirectory) { Path.Combine(dataDirectory, "logs") } else { logDirectory }))
        EnsureDirectory(directory)
        ActivePath = Initialize()
    }

    private func Initialize() string {
        if !ValidateDirectory(directory) { throw DirectoryNotFoundException() }
        using let held = LockDirectoryWithRetry()
        let inherited = InheritedPath(inheritedPath)
        let now = clock.GetUtcNow()
        let suffix = ProcessIdText()
        var stamp = now.ToUnixTimeMilliseconds()
        var path = inherited ?? Path.Combine(directory, "process-${stamp.ToString(CultureInfo.InvariantCulture)}-$suffix.log")
        while inherited == nil && Attributes(path) != nil {
            stamp++
            path = Path.Combine(directory, "process-${stamp.ToString(CultureInfo.InvariantCulture)}-$suffix.log")
        }
        {
            using let stream = Open(path, if Attributes(path) == nil { FileMode.CreateNew } else { FileMode.Append }, FileShare.Read)
        }
        File.SetLastWriteTimeUtc(path, now.UtcDateTime)
        return path
    }

    internal func Append(batch ReadOnlySpan[uint8]) {
        if batch.IsEmpty { return }
        if batch.Length > SegmentBytes { throw ArgumentOutOfRangeException(nameof(batch)) }
        lock gate {
            using let held = LockDirectoryWithRetry()
            let attributes = Attributes(ActivePath)
            if attributes != nil {
                EnsureRegular(ActivePath, attributes.Value)
                let length = FileInfo(ActivePath).Length
                if length + batch.Length > SegmentBytes {
                    Rotate()
                }
            }
            {
                using let stream = Open(ActivePath, FileMode.Append, FileShare.Read)
                stream.Write(batch)
            }
            File.SetLastWriteTimeUtc(ActivePath, clock.GetUtcNow().UtcDateTime)
        }
    }

    internal func Heartbeat() {
        lock gate {
            using let held = LockDirectory()
            if let attributes = Attributes(ActivePath) {
                EnsureRegular(ActivePath, attributes)
                File.SetLastWriteTimeUtc(ActivePath, clock.GetUtcNow().UtcDateTime)
            }
        }
    }

    internal func Prune(pidAlive Func[int32, bool]) {
        lock gate { PruneDirectory(directory, clock, pidAlive) }
    }

    private func InheritedPath(value string?) string? {
        if string.IsNullOrEmpty(value) || !Path.IsPathFullyQualified(value) { return nil }
        try {
            let name = Path.GetFileName(value)
            let match = names.Match(name)
            if !IsCanonical(match) || match.Groups["sidecar"].Success || match.Groups["archive"].Success { return nil }
            let canonical = Path.Combine(directory, name)
            let comparison = if OperatingSystem.IsWindows() { StringComparison.OrdinalIgnoreCase } else { StringComparison.Ordinal }
            if !string.Equals(canonical, value, comparison) { return nil }
            if let attributes = Attributes(canonical) { EnsureRegular(canonical, attributes) }
            return canonical
        } catch (Exception) {
            return nil
        }
    }

    private func Rotate() {
        let stem = ActivePath.Substring(0, ActivePath.Length - 4)
        for var n = Archives; n >= 1; n-- {
            let destination = "${stem}.${n}.log"
            let source = if n == 1 { ActivePath } else { "${stem}.${n - 1}.log" }
            if let attributes = Attributes(source) {
                EnsureRegular(source, attributes)
                File.Move(source, destination, true)
            }
        }
    }

    private func LockDirectory() FileStream -> Open(Path.Combine(directory, ".galaxy-log.lock"), FileMode.OpenOrCreate, FileShare.None)

    private func LockDirectoryWithRetry() FileStream {
        var retries = 0
        while true {
            try {
                return LockDirectory()
            } catch (error IOException) {
                let code = error.HResult
                let contended = if OperatingSystem.IsWindows() { code == -2147024864 || code == -2147024863 }
                                 else { code == 11 || code == 35 }
                if !contended || retries == 20 { rethrow }
            }
            retries++
            lockDelay(TimeSpan.FromMilliseconds(10))
        }
    }

    shared {
        internal func EnsureDirectory(directory string) {
            if ValidateDirectory(directory) { return }
            let created = if OperatingSystem.IsWindows() {
                CreateDirectoryWindows(directory, IntPtr.Zero) != 0
            } else { CreateDirectoryUnix(directory, 0x1C0) == 0 } // 0700
            let error = Marshal.GetLastPInvokeError()
            if !created && !ValidateDirectory(directory) {
                throw IOException("Cannot create log directory '$directory' (OS error $error).")
            }
        }

        private func ValidateDirectory(directory string) bool {
            var current FileAttributes?
            try {
                current = Attributes(directory)
            } catch (DirectoryNotFoundException) {
                return false
            }
            guard let attributes = current else { return false }
            if (attributes & FileAttributes.ReparsePoint) != 0 {
                throw IOException("The log directory must not be a link.")
            }
            if (attributes & FileAttributes.Directory) == 0 { throw IOException("The log directory is not a directory.") }
            return true
        }

        internal func PruneDirectory(directory string, clock TimeProvider, pidAlive Func[int32, bool]) {
            try {
                if !ValidateDirectory(directory) { return }
                using let held = Open(Path.Combine(directory, ".galaxy-log.lock"), FileMode.OpenOrCreate, FileShare.None)
                PruneLocked(directory, clock.GetUtcNow().UtcDateTime, pidAlive)
            } catch (Exception) {
                // Retention must never prevent logging or startup.
            }
        }

        private func PruneLocked(directory string, now DateTime, pidAlive Func[int32, bool]) {
            let files = List[LogEntry]()
            let owners = HashSet[string](StringComparer.Ordinal)
            let protectedOwners = HashSet[string](StringComparer.Ordinal)
            let liveness = Dictionary[int32, bool]()
            // Recheck before enumeration; #146 tracks directory-relative, no-follow pruning.
            if !ValidateDirectory(directory) { return }
            for path in Directory.EnumerateFiles(directory, "process-*.log") {
                let match = names.Match(Path.GetFileName(path))
                if !IsCanonical(match) { continue }
                try {
                    let attributes = File.GetAttributes(path)
                    EnsureRegular(path, attributes)
                    let owner = match.Groups["owner"].Value
                    let sidecar = match.Groups["sidecar"]
                    let entry = LogEntry(path, owner, sidecar.Value.StartsWith("-ext-", StringComparison.Ordinal),
                        match.Groups["archive"].Success, File.GetLastWriteTimeUtc(path), match.Groups["pid"].Value)
                    files.Add(entry)
                    if !entry.Archive && !sidecar.Success {
                        let _ = owners.Add(owner)
                        if IsLive(entry, now, liveness, pidAlive) { let _ = protectedOwners.Add(owner) }
                    }
                } catch (Exception) {}
            }
            files.Sort((a, b) -> {
                let order = b.Modified.CompareTo(a.Modified)
                return if order != 0 { order } else { StringComparer.Ordinal.Compare(a.Path, b.Path) }
            })
            var kept = 0
            for entry in files {
                if !entry.Archive && (protectedOwners.Contains(entry.Owner) ||
                    (entry.ExtensionSidecar && !owners.Contains(entry.Owner) && IsLive(entry, now, liveness, pidAlive))) {
                    kept++
                } else if now - entry.Modified > TimeSpan.FromDays(7) || kept >= 50 {
                    try { File.Delete(entry.Path) } catch (Exception) {}
                } else {
                    kept++
                }
            }
        }

        private func IsLive(entry LogEntry, now DateTime, liveness Dictionary[int32, bool], pidAlive Func[int32, bool]) bool {
            if now - entry.Modified > TimeSpan.FromHours(1) { return false }
            if entry.Pid == "unknown" { return true }
            let pid = int32.Parse(entry.Pid, CultureInfo.InvariantCulture)
            if !liveness.TryGetValue(pid, out var alive) {
                alive = pidAlive(pid)
                liveness.Add(pid, alive)
            }
            return alive
        }

        @DllImport("System.Native", EntryPoint: "SystemNative_MkDir", CharSet: CharSet.Ansi, SetLastError: true)
        private func CreateDirectoryUnix(path string, mode int32) int32;

        @DllImport("kernel32.dll", EntryPoint: "CreateDirectoryW", CharSet: CharSet.Unicode, ExactSpelling: true, SetLastError: true)
        private func CreateDirectoryWindows(path string, securityAttributes IntPtr) int32;

        private func WaitForDirectoryLock(delay TimeSpan) { Thread.Sleep(delay) }

        private let names Regex = Regex(
            "\\A(?<owner>process-(?<stamp>0|[1-9][0-9]*)-(?<pid>unknown|[1-9][0-9]*))(?<sidecar>-ahp(?:-[0-9a-fA-F-]{36})?|-ext-[A-Za-z0-9_.-]+?)?(?:\\.(?<archive>[1-9][0-9]*))?\\.log\\z",
            RegexOptions.CultureInvariant | RegexOptions.NonBacktracking)

        private func IsCanonical(match Match) bool ->
            match.Success && int64.TryParse(match.Groups["stamp"].Value, NumberStyles.None, CultureInfo.InvariantCulture, out _) &&
            (match.Groups["pid"].Value == "unknown" ||
                int32.TryParse(match.Groups["pid"].Value, NumberStyles.None, CultureInfo.InvariantCulture, out _))

        private func Attributes(path string) FileAttributes? {
            try { return File.GetAttributes(path) } catch (FileNotFoundException) { return nil }
        }

        private func EnsureRegular(path string, attributes FileAttributes) {
            if (attributes & (FileAttributes.Directory | FileAttributes.ReparsePoint | FileAttributes.Device)) != 0 {
                throw IOException("A log file must be a regular file.")
            }
            if !OperatingSystem.IsWindows() && (UnixFilePermissions.Read(path).Mode & 0xF000) != 0x8000 {
                throw IOException("A log file must be a regular file.")
            }
        }

        private func Open(path string, mode FileMode, share FileShare) FileStream {
            if let attributes = Attributes(path) { EnsureRegular(path, attributes) }
            let options = FileStreamOptions{Mode: mode, Access: FileAccess.Write, Share: share}
            if !OperatingSystem.IsWindows() {
                options.UnixCreateMode = UnixFileMode.UserRead | UnixFileMode.UserWrite
            }
            return FileStream(path, options)
        }

        private func ProcessIdText() string {
            try {
                let pid = Environment.ProcessId
                if pid > 0 { return pid.ToString(CultureInfo.InvariantCulture) }
            } catch (Exception) {}
            return "unknown"
        }

        internal func IsProcessAlive(pid int32) bool {
            try {
                using let process = Process.GetProcessById(pid)
                return !process.HasExited
            } catch (ArgumentException) {
                return false
            } catch (InvalidOperationException) {
                return false
            } catch (Exception) {
                return true
            }
        }
    }
}

internal data class LogEntry(Path string, Owner string, ExtensionSidecar bool, Archive bool, Modified DateTime, Pid string)
