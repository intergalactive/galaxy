#nullable enable

using System;
using System.Diagnostics;
using System.IO;
using System.IO.Compression;
using System.Runtime.InteropServices;

public static class Tool
{
    public static Process? Launch(string command) => Process.Start(command);
    public static Stream View(string path) => File.OpenRead(path);
    public static Func<string, FileStream> DeferredView() => File.OpenRead;
    public static ZipArchive Archive(string path) => ZipFile.OpenRead(path);
    public static string DirectLocal(string path) => Galaxy.Runtime.Core.LocalWorkspaceFiles.ReadHostText(path);
    public static void DirectTarget() => Galaxy.Runtime.Core.LocalExecutionTarget.SpawnAsync();
    public static void DirectLaunch() => Galaxy.Base.Processes.SupervisorHost.Start();
    public static void DirectNative() => Galaxy.Base.Processes.WindowsNative.CreateProcess();
    public static void DirectBaseline(string path) => Galaxy.Base.IO.UnixAtomicFile.CaptureBaseline(path);
    public static string CombinePath(string root, string name) => Path.Combine(root, name);

    // The test scans these declarations and call sites without executing them.
    [DllImport("libc", EntryPoint = "system")]
    private static extern int NativeShell(nint command);
    [DllImport("libc", EntryPoint = "popen")]
    private static extern nint NativePipe(nint command, nint mode);
    public static int Shell() => NativeShell(0);
    public static nint ShellPipe() => NativePipe(0, 0);
}

namespace Galaxy.Base.IO
{
    internal static class UnixAtomicFile { internal static void CaptureBaseline(string path) { } }
}

namespace Galaxy.Runtime.Core
{
    internal static class LocalWorkspaceFiles { internal static string ReadHostText(string path) => path; }
    internal static class LocalExecutionTarget { internal static void SpawnAsync() { } }
}

namespace Galaxy.Base.Processes
{
    internal static class SupervisorHost { internal static void Start() { } }
    internal static class WindowsNative { internal static void CreateProcess() { } }
}
