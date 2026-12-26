#!/usr/bin/env python3
"""Smoke-test the shipped Linux NativeAOT wrapper or its test-hook build."""

import argparse
import json
import os
from pathlib import Path
import shutil
import signal
import stat
import subprocess
import time


PROXY_LOG = "Proxy environment: HTTP_PROXY=http://proxy.test:8080 HTTPS_PROXY=http://proxy.test:8080"
SUPERVISOR_PID_FILE = "GALAXY_STARTUP_SUPERVISOR_PID_FILE"


class WarmCache(RuntimeError):
    """The out-of-band mutation was not visible to the managed getter."""


def wait_for_startup(child, data):
    deadline = time.monotonic() + 10
    while child.poll() is None and time.monotonic() < deadline:
        # Only the native mutation of the inherited canary enables this log.
        if any(PROXY_LOG in log.read_text() for log in (data / "logs").glob("process-*.log")):
            private = list(data.glob("tmp-*"))
            if len(private) != 1 or not private[0].is_dir() or stat.S_IMODE(private[0].stat().st_mode) != 0o700:
                raise RuntimeError("The wrapper did not create its private temporary directory.")
            return private[0]
        time.sleep(0.05)
    raise RuntimeError("The native canary mutation or the saved proxy did not reach the host.")


def stop_supervisor(pid_file):
    try:
        pid = int(pid_file.read_text())
        if pid <= 1:
            return
        fd = os.pidfd_open(pid)
    except (FileNotFoundError, ProcessLookupError, ValueError):
        return
    try:
        # A recorded PID may have been reused. Signal only our smoke child.
        marker = os.fsencode(f"{SUPERVISOR_PID_FILE}={pid_file}")
        if marker in Path(f"/proc/{pid}/environ").read_bytes().split(b"\0"):
            signal.pidfd_send_signal(fd, signal.SIGKILL)
    except (FileNotFoundError, ProcessLookupError, PermissionError):
        pass
    finally:
        os.close(fd)


def collect_stderr(child, pid_file, timeout=20, drain_timeout=2):
    try:
        _, stderr = child.communicate(timeout=timeout)
        return stderr
    except subprocess.TimeoutExpired:
        child.kill()
        stop_supervisor(pid_file)
        try:
            _, stderr = child.communicate(timeout=drain_timeout)
        except subprocess.TimeoutExpired as pending:
            stderr = (pending.stderr or b"").decode(errors="replace") + "\nFinal stderr drain timed out."
        raise RuntimeError(f"Timed out waiting for wrapper exit or stderr EOF:\n{stderr}") from None


def cleanup(child, pid_file):
    if child.poll() is None:
        child.kill()
    stop_supervisor(pid_file)
    child.stdin.close()
    child.stderr.close()
    try:
        child.wait(timeout=2)
    except subprocess.TimeoutExpired:
        pass


def verify(executable, shim, root, smoke=None):
    data = root / "data"
    data.mkdir(mode=0o700, parents=True)
    ipc = root / "ipc"
    ipc.mkdir(mode=0o700)
    # Keep the socket pathname short without putting smoke files outside the checkout.
    ipc_path = Path(f"/proc/{os.getpid()}/cwd") / ipc.relative_to(Path.cwd())
    (root / "settings.json").write_text(json.dumps({
        "proxyUrl": "http://proxy.test:8080",
        "proxyKerberosServicePrincipal": "HTTP@proxy.test",
    }))
    args = [executable, "--data-dir", data, "--config-source", root, "--log-level", "debug"]
    if smoke is not None:
        args.append(f"--test-wrapper-startup-environment={smoke}")
    pid_file = root / "supervisor.pid"
    child = subprocess.Popen(
        args,
        env={
            "LD_PRELOAD": str(shim),
            "TMPDIR": str(ipc_path),
            "GALAXY_RUNTIME_PROCESS_FILE_LOGGING": "0",
            "GALAXY_STARTUP_CACHE_CANARY": "inherited",
            SUPERVISOR_PID_FILE: str(pid_file),
            "https_proxy": " \t",
        },
        stdin=subprocess.PIPE,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.PIPE,
        text=True,
    )
    try:
        failure = None
        try:
            private = wait_for_startup(child, data)
        except RuntimeError as error:
            failure = error
        stderr = collect_stderr(child, pid_file)
        if failure is not None:
            raise RuntimeError(f"{failure}\n{stderr}")
        if child.returncode != 0:
            raise RuntimeError(f"Wrapper exited {child.returncode}:\n{stderr}")
        if "startup environment canary mutated\n" not in stderr:
            raise RuntimeError("The published wrapper did not reach the native canary mutation.")
        if list(data.glob("tmp-*")):
            raise RuntimeError("The wrapper did not remove its private temporary directory on exit.")
        if smoke is not None:
            notices = stderr.splitlines()
            if "Post-host managed environment cache was warm." in notices:
                raise WarmCache("The managed cache hid the post-host native mutation.")
            if "Post-host managed environment cache was cold." not in notices:
                raise RuntimeError(f"The post-host cache probe did not complete:\n{stderr}")
            handoff = f"Startup supervisor inherited proxy settings and TMPDIR: {private}"
            if "Startup supervisor completed the contained launch." not in notices or handoff not in notices:
                raise RuntimeError(f"The live supervisor did not receive the expected startup settings:\n{stderr}")
    finally:
        cleanup(child, pid_file)


def run_smoke(mode, binary):
    binary = Path(binary).resolve(strict=True)
    scratch = Path("out") / f"startup-environment-canary-{os.getpid()}"
    scratch.mkdir(mode=0o700, parents=True)
    try:
        shim = (scratch / "startup-environment-canary.so").resolve()
        subprocess.run(
            ["cc", "-Wall", "-Wextra", "-Werror", "-fPIC", "-shared",
             "ci/fixtures/startup-environment-canary.c", "-o", str(shim), "-ldl"],
            check=True,
        )
        if mode == "product":
            verify(binary, shim, scratch.resolve() / "product")
            print("Shipped NativeAOT startup passed.")
            return
        verify(binary, shim, scratch.resolve() / "cold", smoke="cold")
        print("NativeAOT startup and real supervisor handoff passed.")
        try:
            verify(binary, shim, scratch.resolve() / "warm", smoke="warm")
        except WarmCache:
            print("NativeAOT negative control rejected the post-host warm cache.")
        else:
            raise RuntimeError("The post-host warm-cache negative control unexpectedly passed.")
    finally:
        shutil.rmtree(scratch)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("mode", choices=("product", "hook"))
    parser.add_argument("binary")
    args = parser.parse_args()
    run_smoke(args.mode, args.binary)
