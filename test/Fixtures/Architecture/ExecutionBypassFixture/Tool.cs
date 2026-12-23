#nullable enable

using System;
using System.Diagnostics;
using System.IO;

public static class Tool
{
    public static Process? Launch(string command) => Process.Start(command);
    public static Stream View(string path) => File.OpenRead(path);
    public static Func<string, FileStream> DeferredView() => File.OpenRead;
    public static string CombinePath(string root, string name) => Path.Combine(root, name);
}
