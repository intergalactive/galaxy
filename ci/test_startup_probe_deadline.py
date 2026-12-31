import os
from pathlib import Path
import runpy
import select
import signal
import subprocess
import sys
import unittest
from unittest.mock import patch

WATCHDOG = Path(__file__).with_name("startup-probe-deadline.py")
# Generous backstop for real process work on a loaded runner.
REAL_WORK = 30


def kill_group(pid):
    if pid is None:
        return
    try:
        os.killpg(pid, signal.SIGKILL)
    except (ProcessLookupError, PermissionError):
        pass


@unittest.skipUnless(os.name == "posix", "uses Unix process groups and pipes")
class StartupProbeDeadlineSmokeTest(unittest.TestCase):
    def test_kills_grandchild_in_its_own_process_group(self):
        watchdog = runpy.run_path(str(WATCHDOG))
        child = (
            "import subprocess, sys; "
            "runtime = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(30)'], "
            "start_new_session=True); print(runtime.pid, flush=True); runtime.wait()"
        )
        wrapper = "import subprocess, sys; sys.exit(subprocess.call([sys.executable, '-c', sys.argv[1]]))"
        with subprocess.Popen([sys.executable, "-c", wrapper, child], stdout=subprocess.PIPE,
                              start_new_session=True) as probe:
            grandchild_pid = None
            pipe_closed = False
            try:
                self.assertTrue(select.select([probe.stdout], [], [], REAL_WORK)[0], "fixture did not start")
                grandchild_pid = int(probe.stdout.readline())
                self.assertNotEqual(os.getpgid(probe.pid), os.getpgid(grandchild_pid))

                watchdog["kill_unix_tree"](probe.pid)
                probe.wait(timeout=REAL_WORK)
                # The grandchild inherits the writer; EOF proves it no longer keeps the pipe open.
                self.assertTrue(select.select([probe.stdout], [], [], REAL_WORK)[0], "grandchild survived cleanup")
                self.assertEqual(b"", probe.stdout.read(1))
                pipe_closed = True
            finally:
                if not pipe_closed:
                    kill_group(grandchild_pid)
                    kill_group(probe.pid)

    def test_kills_runtime_launched_after_the_first_snapshot(self):
        watchdog = runpy.run_path(str(WATCHDOG))
        kill_unix_tree = watchdog["kill_unix_tree"]
        # The launcher starts the runtime in its own session only when told to, after the watchdog has looked.
        launcher = (
            "import subprocess, sys; sys.stdin.readline(); "
            "runtime = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(60)'], "
            "start_new_session=True, stdin=subprocess.DEVNULL); "
            "print(runtime.pid, flush=True); runtime.wait()"
        )
        wrapper = "import subprocess, sys; sys.exit(subprocess.call([sys.executable, '-c', sys.argv[1]]))"
        with subprocess.Popen([sys.executable, "-c", wrapper, launcher], stdin=subprocess.PIPE,
                              stdout=subprocess.PIPE, start_new_session=True) as probe:
            runtime_pids = []
            real_snapshot = kill_unix_tree.__globals__["snapshot_descendants"]

            def snapshot_then_launch(*args, **kwargs):
                descendants = real_snapshot(*args, **kwargs)
                if not runtime_pids:
                    probe.stdin.write(b"go\n")
                    probe.stdin.flush()
                    self.assertTrue(select.select([probe.stdout], [], [], REAL_WORK)[0], "runtime did not start")
                    runtime_pids.append(int(probe.stdout.readline()))
                return descendants

            pipe_closed = False
            kill_unix_tree.__globals__["snapshot_descendants"] = snapshot_then_launch
            try:
                kill_unix_tree(probe.pid)
                self.assertEqual(1, len(runtime_pids), "the fixture never launched the runtime")
                probe.wait(timeout=REAL_WORK)
                self.assertTrue(select.select([probe.stdout], [], [], REAL_WORK)[0],
                                "the late runtime survived cleanup")
                self.assertEqual(b"", probe.stdout.read(1))
                pipe_closed = True
            finally:
                kill_unix_tree.__globals__["snapshot_descendants"] = real_snapshot
                if not pipe_closed:
                    for pid in runtime_pids:
                        kill_group(pid)
                    kill_group(probe.pid)


def run_orphan_watchdog(probe, launcher):
    watchdog = runpy.run_path(str(WATCHDOG))
    command = [sys.executable, "-c", probe, launcher]
    popen = subprocess.Popen

    def start(args, **kwargs):
        if args != command:
            return popen(args, **kwargs)
        process = popen(args, stderr=subprocess.PIPE, **kwargs)
        wait = process.wait

        def wait_until_ready(timeout=None):
            process.wait = wait
            # The outer communicate backstop bounds this read. Keep stdout inherited
            # so the orphan still holds the outer pipe until cleanup kills it.
            if process.stderr.readline() != b"launcher exited\n":
                raise RuntimeError("the launcher did not signal that it exited")
            return wait(timeout=timeout)

        process.wait = wait_until_ready
        return process

    with patch.object(subprocess, "Popen", start):
        return watchdog["run"](command, 0)


@unittest.skipIf(sys.platform == "darwin", "macOS has no subreaper; the stop-then-kill loop covers live launchers only")
class StartupProbeDeadlineOrphanTest(unittest.TestCase):
    def test_deadline_kills_runtime_whose_launcher_already_exited(self):
        windows = os.name == "nt"
        detach = ("creationflags=subprocess.CREATE_NEW_PROCESS_GROUP" if windows
                  else "start_new_session=True")
        # The launcher exits right away, so the runtime is an orphan outside the probe's process group.
        launcher = (
            "import subprocess, sys; "
            "runtime = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(60)'], "
            f"stdin=subprocess.DEVNULL, stderr=subprocess.DEVNULL, {detach}); print(runtime.pid, flush=True)"
        )
        probe = ("import subprocess, sys, time; "
                 "subprocess.run([sys.executable, '-c', sys.argv[1]], check=True); "
                 "sys.stderr.buffer.write(b'launcher exited\\n'); sys.stderr.buffer.flush(); "
                 "time.sleep(60)")
        with subprocess.Popen([sys.executable, __file__, "--orphan-watchdog", probe, launcher],
                              stdin=subprocess.DEVNULL, stdout=subprocess.PIPE) as watchdog:
            try:
                # communicate() needs EOF, which proves no runtime still holds the inherited pipe.
                output, _ = watchdog.communicate(timeout=REAL_WORK)
            except subprocess.TimeoutExpired as timeout:
                watchdog.kill()
                for pid in (timeout.output or b"").split():
                    try:
                        os.kill(int(pid), signal.SIGTERM if windows else signal.SIGKILL)
                    except OSError:
                        pass
                self.fail("the launcher did not start or the orphaned runtime survived deadline cleanup")
            self.assertEqual(124, watchdog.returncode)
            self.assertTrue(output.split(), "the launcher never reported its runtime")


if __name__ == "__main__":
    if sys.argv[1:2] == ["--orphan-watchdog"]:
        sys.exit(run_orphan_watchdog(*sys.argv[2:]))
    unittest.main()
