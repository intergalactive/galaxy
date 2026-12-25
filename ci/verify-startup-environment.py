#!/usr/bin/env python3
"""Verify startup in the published Linux NativeAOT wrapper, without product test hooks."""

import json
import os
from pathlib import Path
import shutil
import stat
import subprocess
import sys
import time


PROXY_LOG = "Proxy environment: HTTP_PROXY=http://proxy.test:8080 HTTPS_PROXY=http://proxy.test:8080"


def wait_for_startup(child, data):
    deadline = time.monotonic() + 10
    while child.poll() is None and time.monotonic() < deadline:
        # Only the native mutation of the inherited canary enables this log.
        if any(PROXY_LOG in log.read_text() for log in (data / "logs").glob("process-*.log")):
            private = list(data.glob("tmp-*"))
            if len(private) != 1 or not private[0].is_dir() or stat.S_IMODE(private[0].stat().st_mode) != 0o700:
                raise RuntimeError("The wrapper did not create its private temporary directory.")
            return
        time.sleep(0.05)
    raise RuntimeError("The native canary mutation or the saved proxy did not reach the host.")


def verify(executable, shim, root):
    data = root / "data"
    data.mkdir(mode=0o700)
    (root / "settings.json").write_text(json.dumps({"proxyUrl": "http://proxy.test:8080"}))
    with subprocess.Popen(
        [executable, "--data-dir", data, "--config-source", root, "--log-level", "debug"],
        env={
            "LD_PRELOAD": str(shim),
            "GALAXY_RUNTIME_PROCESS_FILE_LOGGING": "0",
            "https_proxy": " \t",
        },
        stdin=subprocess.PIPE,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.PIPE,
        text=True,
    ) as child:
        failure = None
        try:
            wait_for_startup(child, data)
        except RuntimeError as error:
            failure = error
        finally:
            try:
                _, stderr = child.communicate(timeout=10)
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


if __name__ == "__main__":
    binary = Path(sys.argv[1]).resolve(strict=True)
    scratch = Path("out") / f"startup-environment-canary-{os.getpid()}"
    scratch.mkdir(mode=0o700, parents=True)
    try:
        shim = (scratch / "startup-environment-canary.so").resolve()
        subprocess.run(
            ["cc", "-Wall", "-Wextra", "-Werror", "-fPIC", "-shared",
             "ci/fixtures/startup-environment-canary.c", "-o", str(shim), "-ldl"],
            check=True,
        )
        verify(binary, shim, scratch.resolve())
    finally:
        shutil.rmtree(scratch)
