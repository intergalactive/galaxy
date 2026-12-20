import os
from pathlib import Path
import runpy
import select
import signal
import subprocess
import sys
import unittest


@unittest.skipUnless(os.name == "posix", "uses Unix process groups and pipes")
class StartupProbeDeadlineSmokeTest(unittest.TestCase):
    def test_kills_grandchild_in_its_own_process_group(self):
        watchdog = runpy.run_path(str(Path(__file__).with_name("startup-probe-deadline.py")))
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
                self.assertTrue(select.select([probe.stdout], [], [], 5)[0], "fixture did not start")
                grandchild_pid = int(probe.stdout.readline())
                self.assertNotEqual(os.getpgid(probe.pid), os.getpgid(grandchild_pid))

                watchdog["kill_unix_tree"](probe.pid)
                probe.wait(timeout=5)
                # The grandchild inherits the writer; EOF proves it no longer keeps the pipe open.
                self.assertTrue(select.select([probe.stdout], [], [], 5)[0], "grandchild survived cleanup")
                self.assertEqual(b"", probe.stdout.read(1))
                pipe_closed = True
            finally:
                if not pipe_closed:
                    if grandchild_pid is not None:
                        try:
                            os.killpg(grandchild_pid, signal.SIGKILL)
                        except ProcessLookupError:
                            pass
                    try:
                        os.killpg(probe.pid, signal.SIGKILL)
                    except ProcessLookupError:
                        pass
