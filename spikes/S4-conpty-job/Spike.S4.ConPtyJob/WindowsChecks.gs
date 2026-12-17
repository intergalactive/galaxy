package Spike.S4.ConPtyJob

import Galaxy.Base.Time
import System
import System.Collections.Generic
import System.ComponentModel
import System.Diagnostics
import System.IO
import System.Runtime.InteropServices
import System.Text
import System.Threading

internal class WindowsChecks {
    private let pump OutputPump
    private let cwd string
    private let self string = Environment.ProcessPath!!
    private let cmd string = Path.Combine(Environment.SystemDirectory, "cmd.exe")
    private let env Dictionary[string, string] = Dictionary[string, string](StringComparer.OrdinalIgnoreCase)

    internal init(pump OutputPump, cwd string) {
        this.pump = pump
        this.cwd = cwd
        env["SystemRoot"] = Environment.GetEnvironmentVariable("SystemRoot")!!
        env["Z_S4"] = "α=β"
        env["a_S4"] = "value with spaces"
    }

    private func Require(ok bool, message string) {
        if !ok {
            throw InvalidOperationException(message)
        }
    }

    private func Echo(pty bool) {
        using let session = WindowsSession(pump, cmd, []string{"/d", "/c", "echo", "CMD-S4"}, cwd, env, pty)
        let output = session.Complete()
        Require(output.Contains("CMD-S4", StringComparison.Ordinal), "cmd output: $output")
    }

    internal func Shells() {
        Echo(true)
        let powershell = Path.Combine(Environment.SystemDirectory, "WindowsPowerShell", "v1.0", "powershell.exe")
        let shellEnv = Dictionary[string, string](env, StringComparer.OrdinalIgnoreCase)
        for key in []string{"Path", "WINDIR", "USERPROFILE", "LOCALAPPDATA", "APPDATA", "TEMP", "TMP", "ProgramFiles"} {
            if let value = Environment.GetEnvironmentVariable(key) {
                shellEnv[key] = value
            }
        }
        let printSize = "[Console]::WriteLine(('SIZE={0}x{1}' -f [Console]::WindowWidth, [Console]::WindowHeight))"
        // ConPTY processes input and resize signals on separate pipes. A line read
        // acknowledges the input, not necessarily the preceding resize.
        let script = "$printSize; if ([Console]::ReadLine() -ne 'continue') { throw 'Missing ConPTY input' }; " +
                     "[Console]::WriteLine(('x' * 16384)); " +
                     "$$resize = [Diagnostics.Stopwatch]::StartNew(); " +
                     "while ([Console]::WindowWidth -ne 97 -or [Console]::WindowHeight -ne 31) { " +
                     "if ($$resize.ElapsedMilliseconds -ge 5000) { throw 'ConPTY resize timed out' }; " +
                     "[Threading.Thread]::Sleep(15) }; $printSize; [Console]::Error.WriteLine('STDERR-S4')"
        let args = []string{"-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script}
        using let session = WindowsSession(pump, powershell, args, cwd, shellEnv, true)
        let _ = session.WaitFor("SIZE=120x40")
        session.Resize(97, 31)
        session.Send("continue\r")
        let output = session.Complete()
        Require(output.Contains("SIZE=97x31", StringComparison.Ordinal), "PowerShell after resize: $output")
        Require(output.Contains("STDERR-S4", StringComparison.Ordinal), "Missing ConPTY stderr: $output")
    }

    internal func Context() {
        // Windows on Arm inserts this entry even into an explicit block.
        // Supply it up front so the child can still compare every UTF-16 unit.
        if RuntimeInformation.ProcessArchitecture == Architecture.Arm64 {
            env["PROCESSOR_ARCHITECTURE"] = "ARM64"
        }
        let block = WindowsStartup.EnvironmentBlock(env)
        let expected = Convert.ToBase64String(Encoding.Unicode.GetBytes(block))
        let args = []string{"--context", cwd, expected}
        using let piped = WindowsSession(pump, self, args, cwd, env, false)
        let output = piped.Complete().Replace("\r\n", "\n")
        Require(output == "CWD=$cwd\nENV_UTF16=$expected\nCONTEXT-MATCH\n", "Unexpected piped context.")
        // The terminal can reflow long lines and insert VT control sequences.
        // Compare the raw block inside the child before it renders the report.
        using let pty = WindowsSession(pump, self, args, cwd, env, true)
        let terminal = pty.Complete()
        Require(terminal.Contains("CONTEXT-MATCH", StringComparison.Ordinal), "Unexpected ConPTY context: $terminal")
    }

    internal func Window() {
        using let piped = WindowsSession(pump, self, []string{"--window"}, cwd, env, false)
        let output = piped.Complete().Replace("\r\n", "\n")
        Require(output == "WINDOW=0\nVISIBLE=0\n", "Piped child unexpectedly has a console: $output")
        // A pseudoconsole may expose a message-only HWND. It must not be visible.
        using let pty = WindowsSession(pump, self, []string{"--window"}, cwd, env, true)
        let terminal = pty.Complete()
        Require(terminal.Contains("VISIBLE=0", StringComparison.Ordinal), "Expected VISIBLE=0 from ConPTY: $terminal")
    }

    internal func Tree(action string) {
        for pty in []bool{false, true} {
            using let session = WindowsSession(pump, self, []string{"--tree"}, cwd, env, pty)
            let output = session.WaitFor(";READY")
            let start = output.IndexOf("GRANDCHILD=", StringComparison.Ordinal)
            let end = output.IndexOf(";READY", StringComparison.Ordinal)
            Require(start >= 0 && end > start, "Missing grandchild PID: $output")
            let offset = start + "GRANDCHILD=".Length
            let pid = int32.Parse(output.Substring(offset, end - offset))
            using let leaf = Process.GetProcessById(pid)
            Require(!leaf.SafeHandle.IsInvalid && !leaf.HasExited, "Grandchild must be live before teardown.")
            if action == "taskkill" {
                CheckTaskKill(session, leaf)
            } else {
                if action == "close-job" {
                    session.CloseJob()
                } else {
                    session.TerminateJob()
                }
                let _ = session.WaitForExit(5000U)
                Require(leaf.WaitForExit(5000), "Grandchild survived $action.")
            }
        }
    }

    private func CheckTaskKill(session WindowsSession, leaf Process) {
        using let runner = TaskKillRunner()
        let clock = ManualTimeProvider()
        let start = clock.GetTimestamp()
        let watch = Stopwatch.StartNew()
        let result = TreeKill.RunAsync(session.ProcessId, clock, runner)
        // Mirror real elapsed time into the same injectable deadline used in the
        // deterministic test. The entire tree must exit before closing the job.
        while !result.IsCompleted {
            clock.Advance(watch.Elapsed - clock.GetElapsedTime(start))
            Thread.Sleep(1)
        }
        Require(result.GetAwaiter().GetResult(), "taskkill exceeded the injected 5 s deadline.")
        let _ = session.WaitForExit(uint32(Math.Max(0L, 5000L - watch.ElapsedMilliseconds)))
        Require(leaf.WaitForExit(int32(Math.Max(0L, 5000L - watch.ElapsedMilliseconds))), "Grandchild survived taskkill.")
        clock.Advance(watch.Elapsed - clock.GetElapsedTime(start))
        Require(clock.GetElapsedTime(start) <= TimeSpan.FromSeconds(5), "Tree exit exceeded the 5 s budget.")
    }

    private func HandleCount() uint32 {
        var count = 0U
        if Native.GetProcessHandleCount(IntPtr(-1), out count) == 0 {
            throw Win32Exception(Marshal.GetLastPInvokeError())
        }
        return count
    }

    internal func Handles() {
        // This probe runs in its own process, not xUnit's test host. Warm both
        // paths before sampling; do not force collection to mask ownership bugs.
        for i in 0 ... 40 {
            Echo(false)
            Echo(true)
        }
        for pty in []bool{false, true} {
            let baseline = HandleCount()
            for i in 0 ... 100 {
                Echo(pty)
            }
            let after = HandleCount()
            Require(after == baseline, "ConPTY=$pty, 100 cycles: $baseline -> $after handles.")
        }
    }
}
