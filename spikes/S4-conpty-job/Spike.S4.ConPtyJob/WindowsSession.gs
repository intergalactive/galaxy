package Spike.S4.ConPtyJob

import Microsoft.Win32.SafeHandles
import System
import System.Collections.Generic
import System.ComponentModel
import System.Diagnostics
import System.IO
import System.Runtime.ExceptionServices
import System.Runtime.InteropServices
import System.Text
import System.Threading

// Sessions are sequential. Reuse one reader and two handoff events so the
// handle census does not include a new managed thread's runtime state per run.
internal class OutputPump : IDisposable {
    private let ready AutoResetEvent = AutoResetEvent(false)
    private let finished AutoResetEvent = AutoResetEvent(false)
    private let thread Thread
    private var pending Action? = nil

    internal init() {
        thread = Thread(() -> {
            for {
                let _ = ready.WaitOne()
                if let read = pending {
                    read.Invoke()
                    let _ = finished.Set()
                } else {
                    return
                }
            }
        })
        thread.IsBackground = true
        thread.Start()
    }

    internal func Start(read Action) {
        if pending != nil {
            throw InvalidOperationException("The previous session has not finished draining.")
        }
        pending = read
        let _ = ready.Set()
    }

    internal func WaitForEof() {
        if !finished.WaitOne(TimeSpan.FromSeconds(10)) {
            throw TimeoutException("Output pipe did not reach EOF after closing the session.")
        }
        pending = nil
    }

    public func Dispose() {
        pending = nil
        let _ = ready.Set()
        if !thread.Join(TimeSpan.FromSeconds(10)) {
            throw TimeoutException("Output pump did not stop.")
        }
        ready.Dispose()
        finished.Dispose()
    }
}

// A single owner drives the session; only the output pump runs concurrently.
internal class WindowsSession : IDisposable {
    private let job SafeJobHandle
    private let input PipePair
    private let output PipePair
    private let writer FileStream
    private let pump OutputPump
    private var drainFailure ExceptionDispatchInfo? = nil
    private let text StringBuilder = StringBuilder()
    private var eof bool = false
    private var console SafePseudoConsoleHandle? = nil
    private var process SafeProcessHandle? = nil
    private var disposed bool = false
    private var pid int32 = 0

    internal prop ProcessId int32 -> pid

    internal init(pump OutputPump, executable string, args []string, cwd string, env IDictionary[string, string], pty bool) {
        this.pump = pump
        if !Path.IsPathFullyQualified(executable) || !Path.IsPathFullyQualified(cwd) || cwd.Contains('\0') {
            throw ArgumentException("An absolute executable and working directory are required.")
        }
        let commandLine = WindowsStartup.CommandLine(executable, args)
        let block = WindowsStartup.EnvironmentBlock(env)
        job = SafeJobHandle.Create()
        try {
            input = PipePair(!pty, false)
            try {
                output = PipePair(false, !pty)
                try {
                    writer = FileStream(input.Write, FileAccess.Write, 1, false)
                    pump.Start(() -> DrainOutput())
                } catch (Exception) {
                    output.Dispose()
                    rethrow
                }
            } catch (Exception) {
                input.Dispose()
                rethrow
            }
        } catch (Exception) {
            job.Dispose()
            rethrow
        }
        try {
            if pty {
                var raw = IntPtr.Zero
                let hr = Native.CreatePseudoConsole(
                    WindowsStartup.Size(120, 40), input.Read.DangerousGetHandle(), output.Write.DangerousGetHandle(), 0U, out raw
                )
                Marshal.ThrowExceptionForHR(hr)
                console = SafePseudoConsoleHandle(raw)
                CloseChildEnds()
            }
            SpawnSuspended(executable, commandLine, cwd, block)
        } catch (Exception) {
            Dispose()
            rethrow
        }
    }

    private func CloseChildEnds() {
        input.Read.Dispose()
        output.Write.Dispose()
    }

    private func SpawnSuspended(executable string, line string, cwd string, block string) {
        using let attributes = SafeProcThreadAttributeList()
        var startup = WindowsStartup.StartupInfo(attributes.DangerousGetHandle())
        var inherit = 0
        var flags = Native.ExtendedStartupInfoPresent | Native.CreateSuspended | Native.CreateUnicodeEnvironment
        if let pty = console {
            attributes.AttachConsole(pty)
        } else {
            inherit = 1
            flags = flags | Native.CreateNoWindow
            startup.StartupInfo.StdInput = input.Read.DangerousGetHandle()
            startup.StartupInfo.StdOutput = output.Write.DangerousGetHandle()
            startup.StartupInfo.StdError = startup.StartupInfo.StdOutput
            attributes.AttachPipes(startup.StartupInfo.StdInput, startup.StartupInfo.StdOutput)
        }

        using let name = SafeUnicodeBuffer(executable)
        using let command = SafeUnicodeBuffer(line)
        using let directory = SafeUnicodeBuffer(cwd)
        // StringToHGlobalUni adds the final NUL.
        using let environment = SafeUnicodeBuffer(block.Substring(0, block.Length - 1))
        var info = default(ProcessInformation)
        if Native.CreateProcessW(
            name.DangerousGetHandle(), command.DangerousGetHandle(), IntPtr.Zero, IntPtr.Zero,
            inherit, flags, environment.DangerousGetHandle(), directory.DangerousGetHandle(),
            ref startup, out info
        ) == 0 {
            throw Win32Exception(Marshal.GetLastPInvokeError())
        }
        process = SafeProcessHandle(info.ProcessHandle, true)
        using let thread = SafeThreadHandle(info.ThreadHandle)
        pid = int32(info.ProcessId)
        CloseChildEnds()
        if Native.AssignProcessToJobObject(job.DangerousGetHandle(), info.ProcessHandle) == 0 {
            let error = Marshal.GetLastPInvokeError()
            // The suspended process is not yet covered by kill-on-close.
            let _ = Native.TerminateProcess(info.ProcessHandle, 1U)
            throw Win32Exception(error)
        }
        if Native.ResumeThread(thread.DangerousGetHandle()) == 0xFFFFFFFFU {
            throw Win32Exception(Marshal.GetLastPInvokeError())
        }
    }

    private func DrainOutput() {
        try {
            using let stream = FileStream(output.Read, FileAccess.Read, 4096, false)
            using let reader = StreamReader(stream, Encoding.UTF8)
            let buffer = [4096]char
            for {
                let count = reader.Read(buffer, 0, buffer.Length)
                if count == 0 {
                    break
                }
                lock text {
                    let _ = text.Append(buffer, 0, count)
                    Monitor.PulseAll(text)
                }
            }
        } catch (ex Exception) {
            drainFailure = ExceptionDispatchInfo.Capture(ex)
        } finally {
            lock text {
                eof = true
                Monitor.PulseAll(text)
            }
        }
    }

    internal func WaitFor(marker string) string {
        let watch = Stopwatch.StartNew()
        lock text {
            for {
                let snapshot = text.ToString()
                if snapshot.Contains(marker, StringComparison.Ordinal) {
                    return snapshot
                }
                let remaining = TimeSpan.FromSeconds(30) - watch.Elapsed
                if eof || remaining <= TimeSpan.Zero {
                    throw TimeoutException("Missing '$marker' in child output: $snapshot")
                }
                let _ = Monitor.Wait(text, remaining)
            }
        }
    }

    internal func Resize(width int32, height int32) {
        let pty = console ?? throw InvalidOperationException("Not a ConPTY session.")
        let hr = Native.ResizePseudoConsole(pty.DangerousGetHandle(), WindowsStartup.Size(width, height))
        GC.KeepAlive(pty)
        Marshal.ThrowExceptionForHR(hr)
    }

    internal func Send(text string) {
        let bytes = Encoding.UTF8.GetBytes(text)
        writer.Write(bytes, 0, bytes.Length)
        writer.Flush()
    }

    internal func CloseJob() {
        job.Dispose()
    }

    internal func TerminateJob() {
        if Native.TerminateJobObject(job.DangerousGetHandle(), 1U) == 0 {
            throw Win32Exception(Marshal.GetLastPInvokeError())
        }
        GC.KeepAlive(job)
    }

    internal func WaitForExit(milliseconds uint32) uint32 {
        let child = process ?? throw InvalidOperationException("No process.")
        let result = Native.WaitForSingleObject(child.DangerousGetHandle(), milliseconds)
        if result == 258U {
            throw TimeoutException("Process $pid did not exit in $milliseconds ms.")
        }
        var code = 0U
        if result != 0U || Native.GetExitCodeProcess(child.DangerousGetHandle(), out code) == 0 {
            throw Win32Exception(Marshal.GetLastPInvokeError())
        }
        GC.KeepAlive(child)
        return code
    }

    internal func Complete() string {
        let code = WaitForExit(30000U)
        Dispose()
        let captured = text.ToString()
        if code != 0U {
            throw InvalidOperationException("Child $pid exited $code: $captured")
        }
        return captured
    }

    public func Dispose() {
        if disposed {
            return
        }
        disposed = true
        CloseJob()
        CloseChildEnds()
        // Older Windows versions can block in ClosePseudoConsole while a final
        // frame is pending. Never wait for EOF or close the reader before this.
        console?.Dispose()
        writer.Dispose()
        try {
            pump.WaitForEof()
            drainFailure?.Throw()
        } finally {
            input.Dispose()
            output.Dispose()
            process?.Dispose()
        }
    }
}
