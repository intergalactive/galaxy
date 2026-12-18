"""Verify that S7 sizes cover the complete, runnable deployment tree."""

import hashlib
import http.client
import os
import queue
import re
import ssl
import stat
import subprocess
import threading

if os.name == "nt":
    import ctypes

    _get_file_attributes = ctypes.WinDLL("kernel32", use_last_error=True).GetFileAttributesW
    _get_file_attributes.argtypes = [ctypes.c_wchar_p]
    _get_file_attributes.restype = ctypes.c_uint32


CHECKS = ("S8:bash+powershell", "S9:quickjs+sandbox", "S10:tls+websocket")
LICENSES = {
    "licenses/tree-sitter.txt",
    "licenses/tree-sitter-bash.txt",
    "licenses/tree-sitter-powershell.txt",
    "licenses/quickjs.txt",
    "QuickJS-NOTICE.md",
}


def expected_assets(rid, form):
    if rid.startswith("win-"):
        s8, s9, sqlite, exe = "s8_tree_sitter.dll", "s9_quickjs.dll", "e_sqlite3.dll", ".exe"
    else:
        suffix = ".dylib" if rid.startswith("osx-") else ".so"
        s8, s9, sqlite, exe = (
            f"libs8_tree_sitter{suffix}", f"libs9_quickjs{suffix}", f"libe_sqlite3{suffix}", ""
        )
    return LICENSES | {"Spike.S7.Combined" + exe, *([sqlite] if form == "aot" else [s8, s9])}


def _is_windows_reparse_point(path):
    if os.name != "nt":
        return False
    # Windows lstat can resolve reparse tags that are not name surrogates.
    attributes = _get_file_attributes(str(path))
    if attributes == 0xFFFFFFFF:
        raise ctypes.WinError(ctypes.get_last_error())
    return bool(attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT)


def _publish_files(directory):
    pending = [directory]
    files = []
    while pending:
        path = pending.pop()
        info = None if _is_windows_reparse_point(path) else path.lstat()
        if info is None or stat.S_ISLNK(info.st_mode):
            raise ValueError(f"Symlinks and reparse points are not allowed in an S7 publish: '{path}'.")
        if stat.S_ISDIR(info.st_mode):
            pending.extend(path.iterdir())
        elif path == directory:
            raise NotADirectoryError(directory)
        elif stat.S_ISREG(info.st_mode):
            files.append((path, info.st_size))
    return sorted(files)


def inventory(directory, *, include_debug=False):
    files = []
    for path, size in _publish_files(directory):
        relative = path.relative_to(directory)
        if not include_debug and (path.suffix.lower() in {".pdb", ".dbg"}
                                  or any(part.endswith(".dSYM") for part in relative.parts)):
            continue
        with path.open("rb") as stream:
            digest = hashlib.file_digest(stream, "sha256").hexdigest()
        files.append({"path": relative.as_posix(), "bytes": size, "sha256": digest})
    return files


def verify_layout(directory, rid, form, layout):
    current = inventory(directory)
    paths = {file["path"] for file in current if file["bytes"] > 0}
    missing = expected_assets(rid, form) - paths
    if missing:
        raise ValueError(f"{rid}/{form} missing or empty required files: {', '.join(sorted(missing))}")
    if form == "aot" and paths & (expected_assets(rid, "r2r") - expected_assets(rid, "aot")):
        raise ValueError(f"{rid}/{form} must link the S8 and S9 libraries, not ship them as sidecars")
    if layout["files"] != current:
        raise ValueError(f"{rid}/{form} inventory does not match the deployment files")
    if layout["publishBytesExcludingDebugSymbols"] != sum(file["bytes"] for file in current):
        raise ValueError(f"{rid}/{form} total does not equal the deployment bytes")
    executable = "Spike.S7.Combined.exe" if rid.startswith("win-") else "Spike.S7.Combined"
    if layout["entryPoint"] != executable or layout["entryPointBytes"] != (directory / executable).stat().st_size:
        raise ValueError(f"{rid}/{form} entry point does not match the deployment")
    if tuple(layout["checks"]) != CHECKS:
        raise ValueError(f"{rid}/{form} asset smoke evidence is incomplete")


def smoke(executable, env):
    native = subprocess.run(
        [executable, "--s7-check-native"], env=env, cwd=executable.parent,
        capture_output=True, text=True, timeout=30, check=False,
    )
    if native.returncode or native.stdout.strip() != "S8 S9 ok":
        raise ValueError(f"S8/S9 native smoke failed: {native.stdout}{native.stderr}")

    with subprocess.Popen(
        [executable, "--s7-check-web"], env=env, cwd=executable.parent,
        stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True,
    ) as server:
        readiness = queue.Queue()
        reader = threading.Thread(target=lambda: readiness.put(server.stdout.readline()))
        reader.start()
        try:
            line = readiness.get(timeout=30)
            match = re.fullmatch(r"https://127\.0\.0\.1:(\d+)", line.strip())
            if not match:
                raise ValueError(f"S10 listener did not start: {line.strip()}")
            # The spike generates an ephemeral self-signed certificate on loopback.
            tls = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
            tls.check_hostname = False
            tls.verify_mode = ssl.CERT_NONE
            connection = http.client.HTTPSConnection(
                "127.0.0.1", int(match[1]), timeout=10, context=tls,
            )
            try:
                connection.request("GET", "/", headers={
                    "Connection": "Upgrade", "Upgrade": "websocket",
                    "Sec-WebSocket-Version": "13", "Sec-WebSocket-Key": "AAECAwQFBgcICQoLDA0ODw==",
                    "Sec-WebSocket-Protocol": "galaxy.jsonrpc.v1",
                })
                reply = connection.getresponse()
                if reply.status != 101 or reply.getheader("Sec-WebSocket-Protocol") != "galaxy.jsonrpc.v1":
                    raise ValueError(f"S10 TLS/WebSocket upgrade returned HTTP {reply.status}")
            finally:
                connection.close()
        except queue.Empty as err:
            raise ValueError("S10 TLS listener timed out") from err
        except http.client.HTTPException as err:
            raise ValueError(f"S10 TLS/WebSocket upgrade failed: {err}") from err
        finally:
            server.kill()
            reader.join()
    return CHECKS
