#!/usr/bin/env python3
"""Bound the advisory startup probe on native hosts."""

import os
import signal
import subprocess
import sys


def main():
    windows = os.name == "nt"
    with subprocess.Popen(["bash", "ci/report-startup.sh", *sys.argv[1:]], start_new_session=not windows) as probe:
        try:
            return probe.wait(timeout=90)
        except subprocess.TimeoutExpired:
            print("Advisory startup probe exceeded its 90-second deadline.", file=sys.stderr)
            if windows:
                try:
                    subprocess.run(["taskkill", "/F", "/T", "/PID", str(probe.pid)], timeout=5, check=False)
                except (OSError, subprocess.TimeoutExpired) as error:
                    print(f"Could not stop the probe process tree: {error}", file=sys.stderr)
                finally:
                    probe.kill()
            else:
                try:
                    os.killpg(probe.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
            return 124


if __name__ == "__main__":
    sys.exit(main())
