using System;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading.Tasks;
using Galaxy.ProcessSupport;
using Galaxy.Sdk;
using Microsoft.Win32.SafeHandles;

internal static class WindowsInheritAllProbe
{
    internal static async Task<int> RunAsync()
    {
        string host = Environment.ProcessPath!;
        var client = new GalaxyClient(new GalaxyClientOptions
        {
            DataDirectory = AppContext.BaseDirectory,
            Connection = RuntimeConnection.ForStdio(host,
                [Path.Combine(AppContext.BaseDirectory, "SdkTrimProbe.dll"), "--sdk-pipe-exit"]),
        });
        SafeFileHandle unrelated = null;
        SdkStdioChild child = null;
        try
        {
            // Create the unrelated process when the runtime pipes already exist.
            child = SdkStdioChild.Start(SdkStdioLaunch.Prepare(client.Configuration),
                beforeWindowsDuplicate: () => unrelated = StartSuspendedInheritingAll(host));
            using var runtime = Process.GetProcessById(child.Id);
            // The test's watchdog bounds this probe, then kills its tree and reports this stage.
            child.Input.WriteByte((byte)'\n');
            Console.Error.WriteLine("inherit-all: waiting for the runtime to exit");
            await runtime.WaitForExitAsync();
            using var stdout = new StreamReader(child.Output, leaveOpen: true);
            using var stderr = new StreamReader(child.Error, leaveOpen: true);
            Console.Error.WriteLine("inherit-all: waiting for runtime pipe EOF");
            var output = await Task.WhenAll(stdout.ReadToEndAsync(), stderr.ReadToEndAsync());
            if (runtime.ExitCode != 0 || output[0] != "stdout\r\n" || output[1] != "stderr\r\n" ||
                WaitForSingleObject(unrelated, 0) != 258)
                throw new InvalidOperationException("Expected both pipe EOFs while the unrelated process was still alive.");
            return 0;
        }
        finally
        {
            if (unrelated != null)
            {
                using (unrelated)
                {
                    _ = TerminateProcess(unrelated, 0);
                    _ = WaitForSingleObject(unrelated, 1000);
                }
            }
            child?.Dispose();
        }
    }

    private static SafeFileHandle StartSuspendedInheritingAll(string host)
    {
        var startup = new WindowsStartupInfoEx
        {
            Size = (uint)(Marshal.SizeOf<WindowsStartupInfoEx>() - IntPtr.Size),
        };
        var command = Marshal.StringToHGlobalUni($"\"{host}\"");
        try
        {
            // No extended handle list: Windows snapshots every inheritable handle at creation.
            const uint createSuspendedWithoutWindow = 0x08000004;
            if (CreateProcess(host, command, 0, 0, 1, createSuspendedWithoutWindow, 0, 0, ref startup, out var child) == 0)
                throw new Win32Exception(Marshal.GetLastWin32Error());
            using var thread = new SafeFileHandle(child.Thread, ownsHandle: true);
            return new SafeFileHandle(child.Process, ownsHandle: true);
        }
        finally
        {
            Marshal.FreeHGlobal(command);
        }
    }

    [DllImport("kernel32.dll", EntryPoint = "CreateProcessW", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
    private static extern int CreateProcess(string application, IntPtr command, IntPtr processSecurity, IntPtr threadSecurity,
        int inheritHandles, uint flags, IntPtr environment, IntPtr cwd, ref WindowsStartupInfoEx startup, out WindowsProcessInfo child);

    [DllImport("kernel32.dll")]
    private static extern uint WaitForSingleObject(SafeFileHandle process, uint milliseconds);

    [DllImport("kernel32.dll")]
    private static extern int TerminateProcess(SafeFileHandle process, uint exitCode);
}
