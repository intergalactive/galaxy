import os
from pathlib import Path
import runpy
import signal
import subprocess
import sys
import unittest
from unittest.mock import Mock, patch


smoke = runpy.run_path(str(Path(__file__).with_name("verify-startup-environment.py")))


@unittest.skipUnless(sys.platform == "linux", "The smoke uses Linux pidfds.")
class StartupSmokeTimeoutTests(unittest.TestCase):
    def start_wrapper(self, pid_file):
        wrapper = subprocess.Popen(
            [sys.executable, "-c", "import sys; sys.stdin.read()"],
            stdin=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
        )
        self.addCleanup(smoke["cleanup"], wrapper, pid_file)
        return wrapper

    def test_timeout_kills_the_supervisor_in_its_own_session(self):
        pid_file = Path(f"out/startup-timeout-test-{os.getpid()}.pid").resolve()
        pid_file.parent.mkdir(exist_ok=True)
        self.addCleanup(pid_file.unlink, missing_ok=True)
        wrapper = self.start_wrapper(pid_file)
        with open(f"/proc/{wrapper.pid}/fd/2", "wb") as inherited_stderr:
            supervisor = subprocess.Popen(
                [sys.executable, "-c", "import signal; signal.pause()"],
                env={**os.environ, smoke["SUPERVISOR_PID_FILE"]: str(pid_file)},
                stderr=inherited_stderr, start_new_session=True,
            )
            inherited_stderr.write(b"supervisor holds stderr open\n")
        try:
            self.assertNotEqual(os.getsid(wrapper.pid), os.getsid(supervisor.pid))
            pid_file.write_text(str(supervisor.pid))
            wrapper.stdin.close()
            wrapper.wait(timeout=2)
            with self.assertRaisesRegex(RuntimeError, r"EOF:\nsupervisor holds stderr open\n\Z"):
                smoke["collect_stderr"](wrapper, pid_file, timeout=0.1)
            self.assertEqual(wrapper.returncode, 0)
            self.assertEqual(supervisor.wait(timeout=2), -signal.SIGKILL)
        finally:
            if supervisor.poll() is None:
                supervisor.kill()
                supervisor.wait(timeout=2)

    def test_final_drain_is_bounded_even_if_stderr_stays_open(self):
        pid_file = Path(f"out/startup-timeout-test-{os.getpid()}.pid")
        wrapper = self.start_wrapper(pid_file)
        with open(f"/proc/{wrapper.pid}/fd/2", "wb", buffering=0) as inherited_stderr:
            inherited_stderr.write(b"partial stderr\n")
            with self.assertRaisesRegex(RuntimeError, r"(?s)partial stderr.*Final stderr drain timed out"):
                smoke["collect_stderr"](wrapper, pid_file, timeout=0.1, drain_timeout=0.1)

    def test_hook_mode_requires_both_supervisor_handoff_and_negative_control(self):
        run = smoke["run_smoke"]
        verify = Mock(side_effect=[None, smoke["WarmCache"]("warm")])
        with patch.dict(run.__globals__, {"verify": verify}), patch.object(subprocess, "run"):
            run("hook", __file__)
            self.assertEqual(["cold", "warm"], [call.kwargs["smoke"] for call in verify.call_args_list])
            verify.side_effect = [None, None]
            with self.assertRaisesRegex(RuntimeError, "negative control unexpectedly passed"):
                run("hook", __file__)


if __name__ == "__main__":
    unittest.main()
