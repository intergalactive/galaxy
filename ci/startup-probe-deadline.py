#!/usr/bin/env python3
"""Bound the advisory startup probe on native hosts."""

from collections import defaultdict
import os
import signal
import subprocess
import sys
import time

DEADLINE_SECONDS = 90
CLEANUP_SECONDS = 10
TIMED_OUT = 124


def snapshot_descendants(root_pid, adopter_pid=None):
    """List live descendants of root_pid, parents first.

    Children of adopter_pid (the subreaper) are included because orphans from the
    probe tree are reparented there. Zombies are skipped: they cannot fork or hold pipes.
    """
    helper = subprocess.Popen(["ps", "-A", "-o", "pid=,ppid=,stat="], stdout=subprocess.PIPE, text=True)
    try:
        listing, _ = helper.communicate(timeout=5)
    except subprocess.TimeoutExpired:
        helper.kill()
        helper.wait()
        raise
    if helper.returncode != 0:
        raise subprocess.CalledProcessError(helper.returncode, helper.args)

    children = defaultdict(list)
    zombies = set()
    for line in listing.splitlines():
        fields = line.split()
        if not fields:
            continue
        pid, parent = int(fields[0]), int(fields[1])
        if pid == helper.pid:
            continue
        if len(fields) > 2 and fields[2].startswith("Z"):
            zombies.add(pid)
        children[parent].append(pid)

    pending = [root_pid]
    if adopter_pid is not None:
        pending.extend(pid for pid in children.pop(adopter_pid, ()) if pid != root_pid)
    descendants = [pid for pid in pending if pid != root_pid]
    seen = set(pending)
    while pending:
        direct = [pid for pid in children.pop(pending.pop(), ()) if pid not in seen]
        seen.update(direct)
        descendants.extend(direct)
        pending.extend(direct)
    return [pid for pid in descendants if pid not in zombies]


def signal_tree(root_pid, descendants, signum, reported):
    for pid in [*reversed(descendants), root_pid]:
        try:
            if pid == root_pid or os.getpgid(pid) == pid:
                os.killpg(pid, signum)
            else:
                os.kill(pid, signum)
        except ProcessLookupError:
            pass
        except OSError as error:
            if pid not in reported:
                reported.add(pid)
                print(f"Could not signal probe process {pid}: {error}", file=sys.stderr)


def try_snapshot(root_pid, adopter_pid):
    try:
        return snapshot_descendants(root_pid, adopter_pid)
    except (OSError, ValueError, subprocess.SubprocessError) as error:
        print(f"Could not list the probe process tree: {error}", file=sys.stderr)
        return None


def kill_unix_tree(root_pid, adopter_pid=None, timeout=CLEANUP_SECONDS):
    """Stop, then kill, the probe tree until no member is left. Returns True once confirmed empty.

    A single snapshot misses a runtime that a launcher starts in its own process group after
    the snapshot. Stopping every member first means none can fork or exit, so a repeat
    enumeration that finds nothing new has seen the whole tree. As a subreaper (Linux),
    the watchdog also keeps orphans of exited launchers in view.
    """
    deadline = time.monotonic() + timeout
    reported = set()
    stopped = set()
    descendants = []
    while True:
        observed = try_snapshot(root_pid, adopter_pid)
        if observed is None:
            break
        descendants = observed
        fresh = [pid for pid in descendants if pid not in stopped]
        if stopped and not fresh:
            break
        signal_tree(root_pid, fresh, signal.SIGSTOP, reported)
        stopped.update(fresh)
        stopped.add(root_pid)
        if time.monotonic() >= deadline:
            break

    while True:
        signal_tree(root_pid, descendants, signal.SIGKILL, reported)
        observed = try_snapshot(root_pid, adopter_pid)
        if observed == []:
            return True
        if observed is not None:
            descendants = observed
        if time.monotonic() >= deadline:
            print(f"Probe processes survived cleanup: {descendants}", file=sys.stderr)
            return False
        time.sleep(0.05)


def become_subreaper():
    """Adopt orphaned probe descendants (Linux PR_SET_CHILD_SUBREAPER), as the containment supervisor does."""
    if not sys.platform.startswith("linux"):
        return None
    import ctypes

    libc = ctypes.CDLL(None, use_errno=True)
    if libc.prctl(36, 1, 0, 0, 0) != 0:
        print(f"Could not adopt orphaned probe processes: {os.strerror(ctypes.get_errno())}", file=sys.stderr)
        return None
    return os.getpid()


def contain_windows():
    """Put this watchdog in a kill-on-close job without breakaway, so every later descendant joins it.

    The probe is started after this, so its whole tree, including late runtimes, stays in the job.
    """
    import ctypes
    from ctypes import wintypes

    class BasicLimits(ctypes.Structure):
        _fields_ = [("PerProcessUserTimeLimit", ctypes.c_int64), ("PerJobUserTimeLimit", ctypes.c_int64),
                    ("LimitFlags", wintypes.DWORD), ("MinimumWorkingSetSize", ctypes.c_size_t),
                    ("MaximumWorkingSetSize", ctypes.c_size_t), ("ActiveProcessLimit", wintypes.DWORD),
                    ("Affinity", ctypes.c_size_t), ("PriorityClass", wintypes.DWORD),
                    ("SchedulingClass", wintypes.DWORD)]

    class IoCounters(ctypes.Structure):
        _fields_ = [(name, ctypes.c_uint64) for name in
                    ("ReadOperationCount", "WriteOperationCount", "OtherOperationCount",
                     "ReadTransferCount", "WriteTransferCount", "OtherTransferCount")]

    class ExtendedLimits(ctypes.Structure):
        _fields_ = [("BasicLimitInformation", BasicLimits), ("IoInfo", IoCounters),
                    ("ProcessMemoryLimit", ctypes.c_size_t), ("JobMemoryLimit", ctypes.c_size_t),
                    ("PeakProcessMemoryUsed", ctypes.c_size_t), ("PeakJobMemoryUsed", ctypes.c_size_t)]

    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel32.CreateJobObjectW.restype = wintypes.HANDLE
    kernel32.CreateJobObjectW.argtypes = (wintypes.LPVOID, wintypes.LPCWSTR)
    kernel32.SetInformationJobObject.restype = wintypes.BOOL
    kernel32.SetInformationJobObject.argtypes = (wintypes.HANDLE, ctypes.c_int, wintypes.LPVOID, wintypes.DWORD)
    kernel32.GetCurrentProcess.restype = wintypes.HANDLE
    kernel32.AssignProcessToJobObject.restype = wintypes.BOOL
    kernel32.AssignProcessToJobObject.argtypes = (wintypes.HANDLE, wintypes.HANDLE)
    kernel32.TerminateJobObject.restype = wintypes.BOOL
    kernel32.TerminateJobObject.argtypes = (wintypes.HANDLE, wintypes.UINT)
    kernel32.CloseHandle.argtypes = (wintypes.HANDLE,)

    job = kernel32.CreateJobObjectW(None, None)
    if not job:
        print(f"Could not create the probe job: {ctypes.WinError(ctypes.get_last_error())}", file=sys.stderr)
        return None
    limits = ExtendedLimits()
    limits.BasicLimitInformation.LimitFlags = 0x2000  # KILL_ON_JOB_CLOSE; no breakaway flags.
    if not (kernel32.SetInformationJobObject(job, 9, ctypes.byref(limits), ctypes.sizeof(limits))
            and kernel32.AssignProcessToJobObject(job, kernel32.GetCurrentProcess())):
        print(f"Could not contain the probe in a job: {ctypes.WinError(ctypes.get_last_error())}", file=sys.stderr)
        kernel32.CloseHandle(job)
        return None

    def terminate(code):
        sys.stdout.flush()
        sys.stderr.flush()
        # This ends the watchdog too, with `code` as its exit status.
        kernel32.TerminateJobObject(job, code)

    return terminate


def run(command, deadline=DEADLINE_SECONDS):
    windows = os.name == "nt"
    terminate_job = contain_windows() if windows else None
    adopter_pid = None if windows else become_subreaper()
    with subprocess.Popen(command, start_new_session=not windows) as probe:
        try:
            return probe.wait(timeout=deadline)
        except subprocess.TimeoutExpired:
            print(f"Advisory startup probe exceeded its {deadline}-second deadline.", file=sys.stderr)
            if terminate_job is not None:
                terminate_job(TIMED_OUT)
            if windows:
                try:
                    subprocess.run(["taskkill", "/F", "/T", "/PID", str(probe.pid)], timeout=5, check=False)
                except (OSError, subprocess.TimeoutExpired) as error:
                    print(f"Could not stop the probe process tree: {error}", file=sys.stderr)
                finally:
                    probe.kill()
            else:
                kill_unix_tree(probe.pid, adopter_pid)
            return TIMED_OUT


def main():
    return run(["bash", "ci/report-startup.sh", *sys.argv[1:]])


if __name__ == "__main__":
    sys.exit(main())
