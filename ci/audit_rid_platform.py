"""Whole-source audit used by the base-revision PR RID planner."""

import re


SOURCE_SUFFIXES = {".gs", ".cs"}
RULES = {
    "OS or runtime identity": (
        r"\b(?:RuntimeInformation|RuntimeIdentifiers?|OSPlatform|PlatformID|OsFact|OsTheory|TestOs|"
        r"(?:Un)?SupportedOSPlatform(?:Guard)?|Is(?:Windows|Linux|MacOS|FreeBSD|Unix)\w*|"
        r"WindowsPathFlavor|SessionPathStyle)\b|\bOperatingSystem\s*\.\s*Is\w+\b|os-gated:|"
        r"#(?:if|elif)\b[^\r\n]*\b(?:WINDOWS|WIN32|LINUX|OSX|MACOS|UNIX)\b"
    ),
    "native interop": (
        r"\b(?:DllImport|LibraryImport|DllImportAttribute|LibraryImportAttribute|NativeLibrary|"
        r"extern|DllNotFoundException|Marshal|UnmanagedCallersOnly|UnmanagedFunctionPointer|"
        r"StructLayout|StructLayoutAttribute|WindowsProcessStructures|NativeMemory|ComImport|Win32Exception)\b"
    ),
    "process or terminal": (
        r"\b(?:ProcessStartInfo|SafeProcessHandle|ProcessContainment|ChildProcess\w*|"
        r"Pty\w*|ConPty\w*|TerminalEmulator|ConsoleKeyInfo)\b|"
        r"\bConsole\s*\.\s*(?:Read\w*|Is\w*Redirected|Set\w*|OpenStandard\w*|"
        r"CancelKeyPress|KeyAvailable|TreatControlCAsInput|InputEncoding|OutputEncoding|"
        r"Cursor\w*|Window\w*|Buffer\w*|Title|Clear|Beep|(?:Fore|Back)groundColor|ResetColor)\b|"
        r"\bEnvironment\s*\.\s*Process(?:Path|Id)\b|"
        r"\bProcess\s*\.\s*(?:Start|GetCurrentProcess|GetProcessById|GetProcesses\w*)\b|"
        r"\bSystem\s*\.\s*Diagnostics\s*\.\s*Process\b|"
        r"(?s:\b(?:using|import)\s+System\s*\.\s*Diagnostics\b.*?"
        r"(?<![.\w])Process(?:\s*[?<\[),{]|\s*->|\s+[a-z_]\w*\s*[;=),]))"
    ),
    "sockets or TLS": (
        r"\b(?:Socket|Sockets|SocketException|SocketError|SocketType|SocketsHttpHandler|"
        r"TcpListener|TcpClient|UnixDomainSocket\w*|NamedPipe\w*|NetworkStream|"
        r"Tls(?:\d+|CipherSuite|Handshake\w*|Settings|Options|Policy|Protocol\w*)|Ssl\w*|X509\w*)\b|"
        r"\bTlsVersionUnsupportedException\s*\.\s*FromHandshake\b|"
        # Releasing this lease controls the lifetime of the concrete socket pool.
        r"\bFetchClientPool\s*\.\s*Lease\b"
    ),
    "path semantics or permissions": (
        r"\b(?:DirectorySeparatorChar|AltDirectorySeparatorChar|VolumeSeparatorChar|"
        r"NormalizeSeparators?\w*|NormalizePath\w*|IsUncPath|UNC|"
        r"(?:Get|Set)?UnixFileMode|PosixPermissions|UnixFilePermissions|"
        r"(?:Get|Set)AccessControl|AccessControl(?:Sections|Type)|FileSystemRights|"
        r"FileSystemAccessRule|FileSecurity|DirectorySecurity|"
        r"FileSystemAclExtensions|chmod|chown|umask)\b|"
        r"\bPath\s*\.\s*(?:PathSeparator|GetFullPath|GetRelativePath|IsPathRooted|IsPathFullyQualified|"
        r"TrimEndingDirectorySeparator|EndsInDirectorySeparator)\b"
    ),
    "environment or host text": (
        r"\bEnvironment\s*\.\s*(?:GetEnvironmentVariables?|SetEnvironmentVariable|"
        r"GetFolderPath|SpecialFolder|NewLine)\b|"
        r'["\'](?:HOME|USERPROFILE|HOMEDRIVE|HOMEPATH|APPDATA|LOCALAPPDATA|'
        r'TMPDIR|XDG_[A-Z_]+|SystemRoot)["\']'
    ),
}
PATTERNS = {name: re.compile(pattern) for name, pattern in RULES.items()}


def findings(text):
    return [name for name, pattern in PATTERNS.items() if pattern.search(text)]
