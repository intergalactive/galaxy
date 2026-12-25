#!/usr/bin/env python3
"""Smoke-test the shipped Linux NativeAOT wrapper and its test-hook build."""

import json
import os
from pathlib import Path
import shutil
import stat
import subprocess
import sys
import time


PROXY_LOG = "Proxy environment: HTTP_PROXY=http://proxy.test:8080 HTTPS_PROXY=http://proxy.test:8080"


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
    with subprocess.Popen(
        args,
        env={
            "LD_PRELOAD": str(shim),
            "TMPDIR": str(ipc_path),
            "GALAXY_RUNTIME_PROCESS_FILE_LOGGING": "0",
            "GALAXY_STARTUP_CACHE_CANARY": "inherited",
            "https_proxy": " \t",
        },
        stdin=subprocess.PIPE,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.PIPE,
        text=True,
    ) as child:
        failure = None
        try:
            private = wait_for_startup(child, data)
        except RuntimeError as error:
            failure = error
        finally:
            try:
                _, stderr = child.communicate(timeout=20)
            except subprocess.TimeoutExpired:
                child.kill()
                _, stderr = child.communicate()
                raise RuntimeError(f"The wrapper did not shut down on EOF:\n{stderr}") from None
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


if __name__ == "__main__":
    binary = Path(sys.argv[1]).resolve(strict=True)
    probe = Path(sys.argv[2]).resolve(strict=True)
    scratch = Path("out") / f"startup-environment-canary-{os.getpid()}"
    scratch.mkdir(mode=0o700, parents=True)
    try:
        shim = (scratch / "startup-environment-canary.so").resolve()
        subprocess.run(
            ["cc", "-Wall", "-Wextra", "-Werror", "-fPIC", "-shared",
             "ci/fixtures/startup-environment-canary.c", "-o", str(shim), "-ldl"],
            check=True,
        )
        verify(binary, shim, scratch.resolve() / "product")
        verify(probe, shim, scratch.resolve() / "cold", smoke="cold")
        print("NativeAOT startup and real supervisor handoff passed.")
        try:
            verify(probe, shim, scratch.resolve() / "warm", smoke="warm")
        except WarmCache:
            print("NativeAOT negative control rejected the post-host warm cache.")
        else:
            raise RuntimeError("The post-host warm-cache negative control unexpectedly passed.")
    finally:
        shutil.rmtree(scratch)
