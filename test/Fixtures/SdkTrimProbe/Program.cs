using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.IO.Pipelines;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;
using Galaxy.Base.Protocol;
using Galaxy.Sdk;
using Microsoft.Win32.SafeHandles;
using PipeOptions = System.IO.Pipelines.PipeOptions;

if (args is ["--linux-spawn-with-lowered-nofile"] && OperatingSystem.IsLinux())
    return await ProbeSpawnWithLoweredLimitAsync();

if (args is ["--linux-spawn-closes-high-fd"] && OperatingSystem.IsLinux())
    return await ProbeSpawnClosesHighDescriptorAsync();

if (args is ["--mac-spawn-inherits-stdin"] && OperatingSystem.IsMacOS())
    return await ProbeMacStdinAsync(closeStdin: false);

if (args is ["--mac-spawn-with-closed-stdin"] && OperatingSystem.IsMacOS())
    return await ProbeMacStdinAsync(closeStdin: true);

var options = new GalaxyClientOptions
{
    DataDirectory = Path.Combine(AppContext.BaseDirectory, "unused-sdk-probe-data"),
    Connection = RuntimeConnection.ForStdio(env: new Dictionary<string, string> { ["EXPLICIT"] = "value" }),
};
// Keep the runtime's one-time ICU loading outside the SDK validation trace.
_ = CultureInfo.GetCultureInfo("en-US");
Console.WriteLine("constructing SDK clients");
var client = new GalaxyClient(options);
var external = new GalaxyClient(new GalaxyClientOptions { Connection = RuntimeConnection.ForUri("http://localhost:8080") });
var scoped = new GalaxyClient(new GalaxyClientOptions { Connection = RuntimeConnection.ForUri("[fe80::1%unused-sdk-zone]:8080") });
Console.WriteLine("constructed SDK clients");

if (client.Connection.Kind != RuntimeConnectionKind.Stdio || client.Connection.Env?["EXPLICIT"] != "value" ||
    external.Connection.OwnsRuntime || scoped.Connection.OwnsRuntime)
    return 1;

GalaxyRpcException error;
using (var document = JsonDocument.Parse("{\"code\":\"example\"}"))
    error = new GalaxyRpcException(-32602, "probe", document.RootElement);

var unavailable = new FeatureUnavailableException("example");
if (error.Data?.GetProperty("code").GetString() != "example" || JsonSerializer.IsReflectionEnabledByDefault ||
    unavailable.Message != "Feature 'example' is not available on this runtime")
    return 1;

const string body = "{\"result\":1152921504606846977}";
foreach (var framing in new[] { FramingKind.ContentLength, FramingKind.Ndjson })
{
    var wire = framing == FramingKind.ContentLength ? $"Content-Length: {body.Length}\r\n\r\n{body}" : body + "\n";
    using var input = new MemoryStream(Encoding.UTF8.GetBytes(wire));
    using var result = new MemoryStream();
    var reader = PipeReader.Create(input);
    var writer = PipeWriter.Create(result, new StreamPipeWriterOptions(leaveOpen: true));
    try
    {
        var transport = new SdkJsonTransport(reader, writer, framing);
        var value = await transport.ReadAsync(CancellationToken.None);
        if (value is not { } message || message.GetProperty("result").GetInt64() != 1152921504606846977L)
            return 1;
        await transport.WriteAsync(message, CancellationToken.None);
        if (Encoding.UTF8.GetString(result.ToArray()) != wire)
            return 1;
    }
    finally
    {
        reader.Complete();
        writer.Complete();
    }
}

Console.WriteLine("SDK JSON framing probe passed (Content-Length and NDJSON)");
await ProbeEngineAsync();
Console.WriteLine("SDK JSON-RPC engine probe passed (Content-Length outbound and callback)");
return 0;

static async Task ProbeEngineAsync()
{
    const FramingKind framing = FramingKind.ContentLength;
    var pipeOptions = new PipeOptions(pauseWriterThreshold: 1024, resumeWriterThreshold: 512);
    var toSdk = new Pipe(pipeOptions);
    var fromSdk = new Pipe(pipeOptions);
    using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(10));
    var engine = new SdkRpcRequests(new SdkJsonTransport(toSdk.Reader, fromSdk.Writer, framing),
        dispatch: (method, parameters, _) => method == "model.resolve" && parameters is { } args
            ? Task.FromResult(args.GetProperty("value"))
            : null);
    var peer = new SdkJsonTransport(fromSdk.Reader, toSdk.Writer, framing);
    var run = engine.RunAsync();

    try
    {
        var call = engine.CallAsync("ping", null, deadline.Token);
        var request = await peer.ReadAsync(deadline.Token) ?? throw new InvalidOperationException("Missing SDK request.");
        var id = request.GetProperty("id");
        if (request.GetProperty("method").GetString() != "ping" || id.ValueKind != JsonValueKind.Number)
            throw new InvalidOperationException("Unexpected SDK request.");

        await peer.WriteAsync(JsonElement.Parse(
            """{"jsonrpc":"2.0","id":7,"method":"model.resolve","params":{"value":42}}"""), deadline.Token);
        var reply = await peer.ReadAsync(deadline.Token) ?? throw new InvalidOperationException("Missing SDK callback reply.");
        if (reply.GetProperty("id").GetInt32() != 7 || reply.GetProperty("result").GetInt32() != 42 || call.IsCompleted)
            throw new InvalidOperationException("Unexpected SDK callback reply.");

        await peer.WriteAsync(JsonElement.Parse(
            $$"""{"jsonrpc":"2.0","id":{{id.GetRawText()}},"result":true}"""), deadline.Token);
        if (!(await call.WaitAsync(deadline.Token)).GetBoolean())
            throw new InvalidOperationException("Unexpected outbound call result.");
    }

    finally
    {
        toSdk.Writer.Complete();
        try { await run.WaitAsync(deadline.Token); }
        finally
        {
            toSdk.Reader.Complete();
            fromSdk.Writer.Complete();
            fromSdk.Reader.Complete();
        }
    }
}

static async Task<int> ProbeMacStdinAsync(bool closeStdin)
{
    using var output = new AnonymousPipeServerStream(PipeDirection.In, HandleInheritability.None);
    int outputFd = output.ClientSafePipeHandle.DangerousGetHandle().ToInt32();
    var launch = new SdkProcessLaunch("/bin/cat", [], false);
    if (closeStdin && UnixProbe.MacClose(0) != 0 && Marshal.GetLastPInvokeError() != 9)
        throw new InvalidOperationException("Could not close the probe's stdin.");
    int pid = launch.SpawnUnix(outputFd, outputFd);
    output.DisposeLocalCopyOfClientHandle();
    using var reader = new StreamReader(output);
    var received = await reader.ReadToEndAsync();
    return UnixProbe.Reap(pid, mac: true) && received == (closeStdin ? "" : "sdk inherited stdin\n") ? 0 : 1;
}

static async Task<int> ProbeSpawnWithLoweredLimitAsync()
{
    const int openFileLimit = 7;
    if (UnixProbe.GetLimit(openFileLimit, out var limits) != 0 || limits.Current <= 64)
        throw new InvalidOperationException("The Linux spawn probe needs a soft descriptor limit above 64.");
    limits.Current = (nuint)Math.Min(1024UL, (ulong)limits.Current - 1);
    if (UnixProbe.SetLimit(openFileLimit, ref limits) != 0)
        throw new InvalidOperationException("Could not lower the probe's soft descriptor limit.");

    using var pipe = new AnonymousPipeServerStream(PipeDirection.In, HandleInheritability.None);
    var output = pipe.ClientSafePipeHandle.DangerousGetHandle().ToInt32();
    var launch = new SdkProcessLaunch("/bin/echo", ["spawned"], false);
    var pid = launch.SpawnUnix(output, output, -1, false);
    pipe.DisposeLocalCopyOfClientHandle();
    using var reader = new StreamReader(pipe);
    var text = await reader.ReadToEndAsync();
    return UnixProbe.Reap(pid) && text == "spawned\n" ? 0 : 1;
}

static async Task<int> ProbeSpawnClosesHighDescriptorAsync()
{
    if (!UnixProbe.SupportsClosingAboveSoftLimit())
        return 0;

    using var input = new AnonymousPipeServerStream(PipeDirection.Out, HandleInheritability.None);
    using var output = new AnonymousPipeServerStream(PipeDirection.In, HandleInheritability.None);
    using var unrelated = new AnonymousPipeServerStream(PipeDirection.In, HandleInheritability.None);
    var unrelatedWriter = unrelated.ClientSafePipeHandle.DangerousGetHandle().ToInt32();
    int highFd = UnixProbe.DuplicateInheritable(unrelatedWriter, 0, 256);
    if (highFd < 0)
        throw new InvalidOperationException("Could not duplicate the unrelated pipe above descriptor 255.");
    using var inherited = new SafeFileHandle((IntPtr)highFd, ownsHandle: true);
    unrelated.DisposeLocalCopyOfClientHandle();

    const int openFileLimit = 7;
    if (UnixProbe.GetLimit(openFileLimit, out var limits) != 0)
        throw new InvalidOperationException("Could not read the probe's descriptor limits.");
    limits.Current = 128;
    if (UnixProbe.SetLimit(openFileLimit, ref limits) != 0)
        throw new InvalidOperationException("Could not lower the probe's soft descriptor limit to 128.");

    var launch = new SdkProcessLaunch("/bin/cat", [], true);
    int outputFd = output.ClientSafePipeHandle.DangerousGetHandle().ToInt32();
    int pid = launch.SpawnUnix(outputFd, outputFd, input.ClientSafePipeHandle.DangerousGetHandle().ToInt32());
    try
    {
        inherited.Dispose();
        input.DisposeLocalCopyOfClientHandle();
        output.DisposeLocalCopyOfClientHandle();
        using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        var buffer = new byte[1];
        if (await unrelated.ReadAsync(buffer, 0, 1, deadline.Token).WaitAsync(deadline.Token) != 0)
            throw new InvalidOperationException("The unrelated pipe did not reach EOF.");
        input.WriteByte(42);
        if (await output.ReadAsync(buffer, 0, 1, deadline.Token).WaitAsync(deadline.Token) != 1 || buffer[0] != 42)
            throw new InvalidOperationException("The child did not echo stdin after the unrelated pipe reached EOF.");
    }
    finally
    {
        input.Dispose();
        if (!UnixProbe.Reap(pid))
            throw new InvalidOperationException("The spawned child did not exit successfully.");
    }
    return 0;
}

file static class UnixProbe
{
    [StructLayout(LayoutKind.Sequential)]
    internal struct FileLimit
    {
        internal nuint Current;
        internal nuint Maximum;
    }

    [DllImport("libc", EntryPoint = "getrlimit", SetLastError = true)]
    internal static extern int GetLimit(int resource, out FileLimit limit);

    [DllImport("libc", EntryPoint = "setrlimit", SetLastError = true)]
    internal static extern int SetLimit(int resource, ref FileLimit limit);

    [DllImport("libc", EntryPoint = "fcntl", SetLastError = true)]
    internal static extern int DuplicateInheritable(int fd, int command, int target);

    [DllImport("libc", EntryPoint = "gnu_get_libc_version")]
    private static extern IntPtr GetGlibcVersion();

    [DllImport("libc", EntryPoint = "waitpid", SetLastError = true)]
    private static extern int LinuxWait(int pid, out int status, int flags);

    [DllImport("/usr/lib/libSystem.B.dylib", EntryPoint = "waitpid", SetLastError = true)]
    private static extern int MacWait(int pid, out int status, int flags);

    [DllImport("/usr/lib/libSystem.B.dylib", EntryPoint = "close", SetLastError = true)]
    internal static extern int MacClose(int fd);

    internal static bool SupportsClosingAboveSoftLimit()
    {
        try { return Version.Parse(Marshal.PtrToStringAnsi(GetGlibcVersion())!) >= new Version(2, 34); }
        catch (EntryPointNotFoundException) { return true; } // musl
    }

    internal static bool Reap(int pid, bool mac = false)
    {
        int result, status;
        do { result = mac ? MacWait(pid, out status, 0) : LinuxWait(pid, out status, 0); }
        while (result == -1 && Marshal.GetLastPInvokeError() == 4);
        return result == pid && status == 0;
    }
}
