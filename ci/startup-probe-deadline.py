#!/usr/bin/env python3
"""Bound the advisory startup probe on native hosts."""

from collections import defaultdict
import os
import signal
import subprocess
import sys


def snapshot_descendants(root_pid):
    listing = subprocess.check_output(["ps", "-A", "-o", "pid=,ppid="], text=True, timeout=5)
    children = defaultdict(list)
    for line in listing.splitlines():
        if not line.strip():
            continue
        pid, parent = map(int, line.split())
        children[parent].append(pid)

    descendants = []
    pending = [root_pid]
    while pending:
        direct = children.pop(pending.pop(), ())
        descendants.extend(direct)
        pending.extend(direct)
    return descendants


def kill_unix_tree(root_pid):
    # Snapshot before killing anything: an orphan can be reparented to init.
    try:
        descendants = snapshot_descendants(root_pid)
    except (OSError, ValueError, subprocess.SubprocessError) as error:
        print(f"Could not list the probe process tree: {error}", file=sys.stderr)
        descendants = []

    for pid in [*reversed(descendants), root_pid]:
        try:
            if pid == root_pid or os.getpgid(pid) == pid:
                os.killpg(pid, signal.SIGKILL)
            else:
                os.kill(pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        except OSError as error:
            print(f"Could not kill probe process {pid}: {error}", file=sys.stderr)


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
                kill_unix_tree(probe.pid)
            return 124


if __name__ == "__main__":
    sys.exit(main())
