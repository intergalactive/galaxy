"""Audit the reviewed PR RID allowlist; candidate output never grants approval."""

import argparse
import json
from pathlib import Path
import re
import subprocess

from classify_changes import RID_MAP, load_rid_map, matching


ROOT = Path(__file__).resolve().parents[1]
RULES = {
    "OS or runtime identity": (
        r"\b(?:OperatingSystem|RuntimeInformation|RuntimeIdentifiers?|OSPlatform|"
        r"SupportedOSPlatform|UnsupportedOSPlatform|OsFact|OsTheory|TestOs|PlatformID|"
        r"Is(?:Windows|Linux|MacOS|FreeBSD|Unix)\w*|WindowsPathFlavor|SessionPathStyle)\b|os-gated:|"
        r"#(?:if|elif)\b[^\r\n]*\b(?:WINDOWS|WIN32|LINUX|OSX|MACOS|UNIX)\b"
    ),
    "native interop": (
        r"\b(?:DllImport|LibraryImport|NativeLibrary|DllNotFoundException|Marshal|"
        r"UnsafeNativeMethods|PublishAot|NativeAot|NativeLibraryLoad|PInvoke|"
        r"Safe(?:File|Process|Wait|Socket)\w*Handle|StructLayout|CallingConvention|"
        r"WindowsProcessStructures|UnmanagedCallersOnly|UnmanagedFunctionPointer|"
        r"NativeMemory|ComImport|Win32Exception)\b"
    ),
    "process or terminal": (
        r"\b(?:Process(?:StartInfo)?|ChildProcess\w*|ProcessContainment|"
        r"Environment\.Process\w*|ProcessSupport|Console|Pty\w*|ConPty\w*|"
        r"TerminalEmulator|RunShell|PowerShellLifecycle|BashLifecycle)\b"
    ),
    "network, TLS or real I/O": (
        r"\b(?:Sockets?|SocketException|SocketError|SocketType|System\.Net\.(?:Sockets|Security)|"
        r"Tls\w*|Ssl\w*|X509\w*|Tcp\w*|NamedPipe\w*|MemoryMapped\w*|NetworkStream|"
        r"HttpClient|HttpMessageHandler|HttpMessageInvoker|SocketsHttpHandler|EngineFetch|FetchStream|"
        r"HeadersTimeoutOnly|(?:Request|Connect|Startup|Io|Read|Write|Headers|Body)Timeout\w*|"
        r"CancelAfter|(?:Read|ReadExactly|ReadLine|Write|Flush|Send|Receive|Connect|Accept)Async)\b|"
        r"\b(?:request|client|stream|socket|transport|response)\s*\.\s*Timeout\b"
    ),
    "filesystem, separators or permissions": (
        r"\b(?:Path|File|Directory)\s*\.|\b(?:FileInfo|DirectoryInfo|FileStream|FileSystem\w*|"
        r"PathTooLongException|(?:Get|Set)?UnixFileMode|PosixPermissions|UnixFilePermissions|"
        r"DirectorySeparatorChar|AltDirectorySeparatorChar|PathSeparator|VolumeSeparatorChar|"
        r"NormalizeSeparators?|NormalizePath|IsUncPath|UNC|chmod|chown|umask)\b"
    ),
    "environment or host text": (
        r"\bEnvironment\s*\.|\b(?:GetEnvironmentVariables?|SetEnvironmentVariable|"
        r"GetFolderPath|SpecialFolder|HOME|USERPROFILE|HOME(?:DRIVE|PATH)|APPDATA|"
        r"LOCALAPPDATA|TMPDIR|XDG_[A-Z_]+|SystemRoot|NewLine)\b"
    ),
}
PATTERNS = {name: re.compile(pattern, re.IGNORECASE) for name, pattern in RULES.items()}
SOURCE_SUFFIXES = {".gs", ".cs"}
DATA_SUFFIXES = {".json", ".txt", ".yaml", ".sse"}
METADATA = {
    "test/Galaxy.Architecture.Tests/async-discipline-suppressions.txt",
    "test/Galaxy.Architecture.Tests/core-exposed.txt",
}


def findings(path, text):
    if Path(path).suffix not in SOURCE_SUFFIXES and path not in METADATA:
        return []
    return sorted((text.count("\n", 0, match.start()) + 1, name, match.group().strip())
                  for name, pattern in PATTERNS.items() for match in pattern.finditer(text))


def check_path(root, path):
    file = root / path
    if (any((root / part).is_symlink() for part in (*reversed(Path(path).parents), Path(path)))
            or not file.is_file() or file.stat().st_mode & 0o111):
        return [f"{path}: expected a regular, non-executable file"]
    if file.suffix not in SOURCE_SUFFIXES | DATA_SUFFIXES:
        return [f"{path}: unsupported portable file type"]
    try:
        text = file.read_text(encoding="utf-8")
        if file.suffix == ".json":
            json.loads(text)
    except (UnicodeError, ValueError) as error:
        return [f"{path}: {error}"]
    return [f"{path}:{line}: {name}: {token}" for line, name, token in findings(path, text)]


def check_allowlist(root, mapping):
    return [issue for path in mapping["reduced"] for issue in check_path(root, path)]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--candidates-from", type=Path, metavar="LEGACY_MAP",
                        help="emit exact candidate paths from the historical review scope")
    args = parser.parse_args()
    if args.candidates_from:
        seed = json.loads(args.candidates_from.read_text(encoding="utf-8"))
        tracked = subprocess.check_output(["git", "ls-files", "-z"], cwd=ROOT).decode().split("\0")
        candidates = sorted(path for path in set(tracked) if path and
                            matching(path, seed["reduced"]) and
                            (path == "ci/project-graph.json" or not matching(path, seed["full"], recursive=True))
                            and not check_path(ROOT, path))
        print(json.dumps(candidates, indent=2))
        return
    failures = check_allowlist(ROOT, load_rid_map(RID_MAP))
    if failures:
        parser.exit(1, "\n".join(failures) + "\n")


if __name__ == "__main__":
    main()
