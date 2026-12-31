using System;
using System.Collections.Generic;
using System.Diagnostics;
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

if (args is ["--linux-spawn-refuses-descriptors"] && OperatingSystem.IsLinux())
    return ProbeSpawnRefusesDescriptors();

if (args is ["--unix-spawn-with-key-fd"] && (OperatingSystem.IsLinux() || OperatingSystem.IsMacOS()))
    return await ProbeSpawnWithKeyDescriptorAsync();

if (args is ["--sdk-read-key", _, "--stdio", ..])
{
    int key = Array.IndexOf(args, "--secret-store-key");
    if (key < 0 || !string.Equals(args[key + 1], "fd:" + args[1], StringComparison.Ordinal))
        throw new InvalidOperationException("The child did not receive the requested key argument.");
    int keyFd = int.Parse(args[1], CultureInfo.InvariantCulture);
    if (OperatingSystem.IsLinux())
    {
        const string descriptors = "/proc/thread-self/fd";
        string keyPath = Path.Combine(descriptors, args[1]);
        // Linux reports an anonymous pipe's identity as pipe:[inode], shared by all its descriptors.
        string identity = new FileInfo(keyPath).LinkTarget;
        if (identity is null || !identity.StartsWith("pipe:[", StringComparison.Ordinal))
            throw new InvalidOperationException("The key descriptor does not refer to an anonymous pipe.");
        foreach (string path in Directory.EnumerateFileSystemEntries(descriptors))
            if (path != keyPath && string.Equals(new FileInfo(path).LinkTarget, identity, StringComparison.Ordinal))
                throw new InvalidOperationException($"Descriptor {Path.GetFileName(path)} also refers to the key pipe.");
    }
    using var handle = new SafeFileHandle((IntPtr)keyFd, ownsHandle: true);
    using var stream = new FileStream(handle, FileAccess.Read);
    Console.WriteLine(stream.ReadByte());
    Console.WriteLine(Console.ReadLine());
    return 0;
}

if (args is ["--mac-spawn-inherits-stdin"] && OperatingSystem.IsMacOS())
    return await ProbeMacStdinAsync(unavailableStdin: false);

if (args is ["--mac-spawn-with-unavailable-stdin"] && OperatingSystem.IsMacOS())
    return await ProbeMacStdinAsync(unavailableStdin: true);

if (args is ["--sdk-low-stdio-fd"] && (OperatingSystem.IsLinux() || OperatingSystem.IsMacOS()))
    return await ProbeLowStdioFdAsync();

if (args is ["--sdk-stdio-launch"])
    return await ProbeStdioLaunchAsync();

if (args is ["--sdk-dispose-live-child"])
    return await ProbeDisposeLiveChildAsync();

if (args is ["--sdk-block-on-stdin", "--stdio", ..])
{
    Console.WriteLine("ready");
    Console.ReadLine();
    return 0;
}

if (args is ["--sdk-inherit-all"] && OperatingSystem.IsWindows())
    return await WindowsInheritAllProbe.RunAsync();

if (args is ["--sdk-pipe-exit", "--stdio", ..])
{
    Console.ReadLine();
    Console.WriteLine("stdout");
    Console.Error.WriteLine("stderr");
    return 0;
}

if (args is ["--sdk-env-echo", "--stdio", ..])
{
    Console.WriteLine(Environment.CurrentDirectory);
    Console.WriteLine(Environment.GetEnvironmentVariable("GALAXY_ASKPASS_ENDPOINT") ?? "absent");
    Console.WriteLine(Environment.GetEnvironmentVariable("DOTNET_GCHeapHardLimit") ?? "absent");
    Console.WriteLine(Environment.GetEnvironmentVariable("GALAXY_RUNTIME_PROCESS_FILE_LOGGING"));
    Console.WriteLine(Environment.GetEnvironmentVariable("GALAXY_TEST_PARENT") ?? "absent");
    Console.WriteLine(Environment.GetEnvironmentVariable("GALAXY_TEST_CONFIGURED") ?? "absent");
    Console.WriteLine(Environment.GetEnvironmentVariables().Contains("GALAXY_TEST_CONFIGURED") ? "uppercase" : "not-uppercase");
    if (OperatingSystem.IsWindows())
        Console.WriteLine(StdioSignalProbe.HasHiddenPrivateConsole() ? "hidden-private-console" : "unexpected-console");
    else
        Console.WriteLine($"{Environment.GetEnvironmentVariable("Path")}/{Environment.GetEnvironmentVariable("PATH")}");
    Console.Error.WriteLine("ready");
    Console.WriteLine(Console.ReadLine());
    return 0;
}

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

static async Task<int> ProbeStdioLaunchAsync()
{
    string host = Environment.ProcessPath!;
    string probe = Path.Combine(AppContext.BaseDirectory, "SdkTrimProbe.dll");
    string cwd = Directory.GetParent(AppContext.BaseDirectory.TrimEnd(Path.DirectorySeparatorChar))!.FullName;
    Environment.SetEnvironmentVariable("GALAXY_RUNTIME_PATH", host);
    Environment.SetEnvironmentVariable("GALAXY_ASKPASS_ENDPOINT", "inherited-endpoint");
    Environment.SetEnvironmentVariable("GALAXY_RUNTIME_PROCESS_FILE_LOGGING", "1");
    Environment.SetEnvironmentVariable("DOTNET_GCHeapHardLimit", "20000000");
    Environment.SetEnvironmentVariable("GALAXY_TEST_PARENT", "parent-value");
    if (!OperatingSystem.IsWindows())
    {
        Environment.SetEnvironmentVariable("Path", "mixed");
        Environment.SetEnvironmentVariable("PATH", "upper");
        // Isolate this probe before signaling its own group, not the test runner's group.
        if (StdioSignalProbe.SetOwnGroup() != 0)
            throw new InvalidOperationException("Could not isolate the signal probe.");
    }

    try
    {
        using var unexpected = new GalaxyClient(new GalaxyClientOptions { DataDirectory = cwd }).SpawnStdio();
        throw new InvalidOperationException("GALAXY_RUNTIME_PATH unexpectedly selected an executable.");
    }
    catch (GalaxyStartupException error) when (error.Message.StartsWith("No runtime executable is available for ", StringComparison.Ordinal))
    {
    }

    // The test's watchdog bounds this probe, then kills its tree and reports the stage below.
    var configured = new Dictionary<string, string> { ["Galaxy_Test_Configured"] = "configured-value" };
    if (OperatingSystem.IsWindows() && Environment.GetEnvironmentVariable("SYSTEMROOT") is { } systemRoot)
        configured.Add("SYSTEMROOT", systemRoot);
    if (!OperatingSystem.IsWindows())
        configured.Add("GALAXY_TEST_CONFIGURED", "configured-value");

    foreach (var (logging, connectionEnv, clientEnv, sendSignal) in new (bool?, bool, bool, bool)[]
        { (true, false, false, true), (false, false, false, false), (null, false, false, false),
          (null, true, false, false), (null, false, true, false) })
    {
        var client = new GalaxyClient(new GalaxyClientOptions
        {
            DataDirectory = cwd,
            WorkingDirectory = cwd,
            Connection = RuntimeConnection.ForStdio(host,
                [probe, "--sdk-env-echo"], env: connectionEnv ? configured : null),
            Env = clientEnv ? configured : null,
            FileLogging = logging,
            RuntimeMemoryLimitBytes = 268435456,
        });
        Console.Error.WriteLine($"stdio-launch: reading output (logging {logging}, connection env {connectionEnv}, client env {clientEnv})");
        using var child = client.SpawnStdio();
        using var output = new StreamReader(child.Output, leaveOpen: true);
        using var error = new StreamReader(child.Error, leaveOpen: true);
        Check("ready", await error.ReadLineAsync());
        Check(cwd, await output.ReadLineAsync());
        Check("absent", await output.ReadLineAsync());
        Check("10000000", await output.ReadLineAsync());
        Check(logging == true ? "1" : "0", await output.ReadLineAsync());
        bool replaced = connectionEnv || clientEnv;
        Check(replaced ? "absent" : "parent-value", await output.ReadLineAsync());
        Check(replaced ? "configured-value" : "absent", await output.ReadLineAsync());
        Check(replaced ? "uppercase" : "not-uppercase", await output.ReadLineAsync());
        if (OperatingSystem.IsWindows())
        {
            Check("hidden-private-console", await output.ReadLineAsync());
        }
        else
        {
            Check(replaced ? "/" : "mixed/upper", await output.ReadLineAsync());
            if (sendSignal)
            {
                if (StdioSignalProbe.GetGroup(child.Id) != child.Id)
                    throw new InvalidOperationException("The child did not get its own process group.");
                var delivered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
                using var handler = PosixSignalRegistration.Create(PosixSignal.SIGINT, context =>
                {
                    context.Cancel = true;
                    delivered.TrySetResult();
                });
                if (StdioSignalProbe.SignalGroup(-Environment.ProcessId) != 0)
                    throw new InvalidOperationException("Could not send SIGINT to the probe's process group.");
                Console.Error.WriteLine("stdio-launch: waiting for SIGINT delivery");
                await delivered.Task;
            }
        }
        Console.Error.WriteLine("stdio-launch: waiting for the echo and output EOF");
        await child.Input.WriteAsync("still running\n"u8.ToArray());
        await child.Input.FlushAsync();
        Check("still running", await output.ReadLineAsync());
        Check(null, await output.ReadLineAsync());
        child.Dispose();
        if (child.StopFailure is { } failure)
            throw new InvalidOperationException("Could not dispose the exiting runtime.", failure);
    }
    return 0;

    static void Check(string expected, string actual)
    {
        if (!string.Equals(expected, actual, StringComparison.Ordinal))
            throw new InvalidOperationException($"Expected '{expected}', received '{actual}'.");
    }
}

static async Task<int> ProbeDisposeLiveChildAsync()
{
    var client = new GalaxyClient(new GalaxyClientOptions
    {
        DataDirectory = AppContext.BaseDirectory,
        Connection = RuntimeConnection.ForStdio(Environment.ProcessPath!,
            [Path.Combine(AppContext.BaseDirectory, "SdkTrimProbe.dll"), "--sdk-block-on-stdin"]),
    });
    // The test's watchdog bounds this probe, then kills its tree and reports its output.
    using var child = client.SpawnStdio();
    using var output = new StreamReader(child.Output, leaveOpen: true);
    Console.Error.WriteLine("dispose-live-child: waiting for the child's ready line");
    if (await output.ReadLineAsync() != "ready")
        throw new InvalidOperationException("The child did not reach its stdin read.");

    // On Windows retain a separate process handle across SDK disposal. Do not let Process reap on Unix.
    using var process = OperatingSystem.IsWindows() ? Process.GetProcessById(child.Id) : null;
    if (process is not null)
        _ = process.SafeHandle;
    Console.Error.WriteLine("dispose-live-child: disposing the live child");
    await Task.Run(child.Dispose);
    if (child.StopFailure is { } failure)
        throw new InvalidOperationException("Could not dispose the live runtime.", failure);
    if (process is not null)
    {
        Console.Error.WriteLine("dispose-live-child: waiting for the child to exit");
        await process.WaitForExitAsync();
        if (process.ExitCode != 1)
            throw new InvalidOperationException($"Expected Windows termination, got exit code {process.ExitCode}.");
    }
    else if (!UnixProbe.HasNoChild(child.Id))
    {
        throw new InvalidOperationException("The SDK did not terminate and reap the Unix child.");
    }
    return 0;
}

static async Task ProbeEngineAsync()
{
    const FramingKind framing = FramingKind.ContentLength;
    var pipeOptions = new PipeOptions(pauseWriterThreshold: 1024, resumeWriterThreshold: 512);
    var toSdk = new Pipe(pipeOptions);
    var fromSdk = new Pipe(pipeOptions);
    // The default probe also runs standalone, without the SDK test driver's watchdog.
    using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(10));
    var engine = new SdkRpcRequests(new SdkJsonTransport(toSdk.Reader, fromSdk.Writer, framing),
        resolveCallback: (method, parameters) => method == "model.resolve" && parameters is { } args
            ? _ => Task.FromResult(args.GetProperty("value"))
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

static async Task<int> ProbeLowStdioFdAsync()
{
    using var input = new AnonymousPipeServerStream(PipeDirection.Out, HandleInheritability.None);
    using var output = new AnonymousPipeServerStream(PipeDirection.In, HandleInheritability.None);
    int inputFd = input.ClientSafePipeHandle.DangerousGetHandle().ToInt32();
    int outputFd = output.ClientSafePipeHandle.DangerousGetHandle().ToInt32();
    bool mac = OperatingSystem.IsMacOS();
    var launch = new SdkProcessLaunch("/bin/cat", [], true);
    // Reproduce a pipe at fd 0 without racing any other open in this isolated probe.
    if ((mac ? UnixProbe.MacDup2(inputFd, 0) : UnixProbe.LinuxDup2(inputFd, 0)) != 0)
        throw new InvalidOperationException("Could not place the child pipe at fd 0.");
    int pid;
    using (var low = new SafeFileHandle(IntPtr.Zero, ownsHandle: true))
        pid = launch.SpawnUnix(outputFd, outputFd, low.DangerousGetHandle().ToInt32());
    input.DisposeLocalCopyOfClientHandle();
    output.DisposeLocalCopyOfClientHandle();
    input.WriteByte(42);
    input.Dispose();
    using var reader = new StreamReader(output);
    // The test's watchdog bounds this probe, then kills its tree and reports the stage below.
    Console.Error.WriteLine("low-stdio-fd: reading child output");
    var received = await reader.ReadToEndAsync();
    return UnixProbe.Reap(pid, mac) && received == "*" ? 0 : 1;
}

static async Task<int> ProbeMacStdinAsync(bool unavailableStdin)
{
    using var output = new AnonymousPipeServerStream(PipeDirection.In, HandleInheritability.None);
    int outputFd = output.ClientSafePipeHandle.DangerousGetHandle().ToInt32();
    var launch = new SdkProcessLaunch("/bin/cat", [], false);
    // A negative descriptor cannot become valid between setup and the native snapshot.
    int pid = launch.SpawnUnix(outputFd, outputFd, macStdinSource: unavailableStdin ? -1 : 0);
    output.DisposeLocalCopyOfClientHandle();
    using var reader = new StreamReader(output);
    var received = await reader.ReadToEndAsync();
    return UnixProbe.Reap(pid, mac: true) && received == (unavailableStdin ? "" : "sdk inherited stdin\n") ? 0 : 1;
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
        // The test's watchdog bounds this probe, then kills its tree and reports the stage below.
        var buffer = new byte[1];
        Console.Error.WriteLine("closes-high-fd: waiting for unrelated pipe EOF");
        if (await unrelated.ReadAsync(buffer, 0, 1) != 0)
            throw new InvalidOperationException("The unrelated pipe did not reach EOF.");
        input.WriteByte(42);
        Console.Error.WriteLine("closes-high-fd: waiting for child echo");
        if (await output.ReadAsync(buffer, 0, 1) != 1 || buffer[0] != 42)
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

static int ProbeSpawnRefusesDescriptors()
{
    using var output = new AnonymousPipeServerStream(PipeDirection.In, HandleInheritability.None);
    int outputFd = output.ClientSafePipeHandle.DangerousGetHandle().ToInt32();
    var launch = new SdkProcessLaunch("/bin/true", [], false, workingDirectory: AppContext.BaseDirectory);

    CheckRefusal(() => launch.SpawnUnix(outputFd, outputFd, useLinuxCloseFrom: false,
        linuxDescriptorDirectory: "/proc/thread-self/fd/unlistable"));
    bool glibc = SdkUnixSpawn.LinuxUsesGlibc();

    Exception failure = null;
    var thread = new Thread(() =>
    {
        try
        {
            // Sandboxed runners may block unshare. The lowered-limit checks still run there.
            const int cloneFiles = 0x400;
            if (UnixProbe.Unshare(cloneFiles) != 0 && Marshal.GetLastPInvokeError() is not (1 or 13 or 38))
                throw new InvalidOperationException("Could not create a private descriptor table.");
            int highFd = UnixProbe.DuplicateInheritable(outputFd, 0, 256);
            if (highFd < 0)
                throw new InvalidOperationException("Could not open an inheritable descriptor above the new soft limit.");
            using var inherited = new SafeFileHandle((IntPtr)highFd, ownsHandle: true);
            var keyed = new SdkProcessLaunch("/bin/true", [], false, keyFd: highFd);
            using var pinnedKey = keyed.PinKeyDescriptor();
            var client = new GalaxyClient(new GalaxyClientOptions
            {
                DataDirectory = AppContext.BaseDirectory,
                SecretStore = new SecretStore(SecretStoreKind.EncryptedFile,
                    new SecretStoreKey(SecretStoreKeyKind.FileDescriptor, highFd)),
                Connection = RuntimeConnection.ForStdio(path: "/bin/true"),
            });
            const int openFileLimit = 7;
            if (UnixProbe.GetLimit(openFileLimit, out var limits) != 0)
                throw new InvalidOperationException("Could not read the probe's descriptor limits.");
            limits.Current = (nuint)highFd;
            if (UnixProbe.SetLimit(openFileLimit, ref limits) != 0)
                throw new InvalidOperationException("Could not lower the probe's soft descriptor limit to the descriptor number.");

            Console.WriteLine(highFd.ToString(CultureInfo.InvariantCulture));
            if (glibc)
                CheckRefusal(() => launch.SpawnUnix(outputFd, outputFd, useLinuxCloseFrom: false));

            CheckRefusal(() => keyed.SpawnUnix(outputFd, outputFd, keySource: pinnedKey));
            CheckRefusal(() => WithLowLimit(pinOnly: true));
            CheckRefusal(() => WithLowLimit(pinOnly: false));

            int WithLowLimit(bool pinOnly)
            {
                var low = limits;
                low.Current = 4; // Pinning the key requires a duplicate at descriptor 4 or higher.
                if (UnixProbe.SetLimit(openFileLimit, ref low) != 0)
                    throw new InvalidOperationException("Could not lower the descriptor limit below the pinning range.");
                try
                {
                    if (pinOnly)
                    {
                        using var key = keyed.PinKeyDescriptor();
                        throw new InvalidOperationException("Pinning unexpectedly accepted the key descriptor.");
                    }
                    using var child = client.SpawnStdio();
                    return child.Id;
                }
                finally
                {
                    if (UnixProbe.SetLimit(openFileLimit, ref limits) != 0)
                        throw new InvalidOperationException("Could not restore the descriptor limit after the launch attempt.");
                }
            }
        }
        catch (Exception error) { failure = error; }
    });
    thread.Start();
    thread.Join();
    if (failure is not null)
        throw new InvalidOperationException("The legacy descriptor probe failed.", failure);
    return 0;

    static void CheckRefusal(Func<int> spawn)
    {
        try
        {
            int pid = spawn();
            UnixProbe.Reap(pid);
            throw new InvalidOperationException("Descriptor isolation unexpectedly spawned a child.");
        }
        catch (GalaxyStartupException error)
        {
            if (!UnixProbe.HasNoChild(-1))
                throw new InvalidOperationException("A child existed after a failed launch.", error);
            Console.WriteLine(error.Message);
        }
    }
}

static async Task<int> ProbeSpawnWithKeyDescriptorAsync()
{
    using var key = new AnonymousPipeServerStream(PipeDirection.Out, HandleInheritability.None);
    using var lowerPipe = new AnonymousPipeServerStream(PipeDirection.In, HandleInheritability.None);
    using var upperPipe = new AnonymousPipeServerStream(PipeDirection.In, HandleInheritability.None);
    using var lowerWriter = UnixProbe.DuplicatePipeWriter(lowerPipe, 32);
    int lowerFd = lowerWriter.DangerousGetHandle().ToInt32();
    int keyFd = SdkUnixSpawn.DuplicateCloseOnExec(key.ClientSafePipeHandle.DangerousGetHandle().ToInt32(), minimum: lowerFd + 1);
    using var keyHandle = new SafeFileHandle((IntPtr)keyFd, ownsHandle: true);
    using var upperWriter = UnixProbe.DuplicatePipeWriter(upperPipe, keyFd + 1);
    if (!(lowerFd < keyFd && keyFd < upperWriter.DangerousGetHandle().ToInt32()))
        throw new InvalidOperationException("Expected an inheritable writer on either side of the key descriptor.");

    var client = new GalaxyClient(new GalaxyClientOptions
    {
        DataDirectory = AppContext.BaseDirectory,
        SecretStore = new SecretStore(SecretStoreKind.EncryptedFile, new SecretStoreKey(SecretStoreKeyKind.FileDescriptor, keyFd)),
        Connection = RuntimeConnection.ForStdio(path: Environment.ProcessPath!, args:
            [Path.Combine(AppContext.BaseDirectory, "SdkTrimProbe.dll"), "--sdk-read-key", keyFd.ToString(CultureInfo.InvariantCulture)]),
    });
    key.WriteByte(42);
    using var child = client.SpawnStdio();
    lowerWriter.Dispose();
    upperWriter.Dispose();
    // The test's watchdog bounds this probe, then kills its tree and reports the stage below.
    using var reader = new StreamReader(child.Output);
    var buffer = new byte[1];
    Console.Error.WriteLine("key-fd: reading the key and unrelated pipe EOFs");
    if (await reader.ReadLineAsync() != "42" ||
        await lowerPipe.ReadAsync(buffer) != 0 ||
        await upperPipe.ReadAsync(buffer) != 0)
        throw new InvalidOperationException("The child failed to inherit only its stdio and key descriptor.");
    Console.Error.WriteLine("key-fd: checking the child is alive");
    await child.Input.WriteAsync("alive\n"u8.ToArray());
    if (await reader.ReadLineAsync() != "alive")
        throw new InvalidOperationException("The child did not remain alive while the unrelated pipes reached EOF.");
    return 0;
}

file static class StdioSignalProbe
{
    internal static int SetOwnGroup() => OperatingSystem.IsMacOS() ? MacSetGroup(0, 0) : LinuxSetGroup(0, 0);
    internal static int GetGroup(int pid) => OperatingSystem.IsMacOS() ? MacGetGroup(pid) : LinuxGetGroup(pid);
    internal static int SignalGroup(int group) => OperatingSystem.IsMacOS() ? MacKill(group, 2) : LinuxKill(group, 2);

    internal static bool HasHiddenPrivateConsole() =>
        GetConsoleProcessList(out uint process, 1) == 1 && process == (uint)Environment.ProcessId &&
        IsWindowVisible(GetConsoleWindow()) == 0;

    [DllImport("kernel32.dll")]
    private static extern uint GetConsoleProcessList(out uint process, uint count);
    [DllImport("kernel32.dll")]
    private static extern IntPtr GetConsoleWindow();
    [DllImport("user32.dll")]
    private static extern int IsWindowVisible(IntPtr window);
    [DllImport("libc", EntryPoint = "setpgid")]
    private static extern int LinuxSetGroup(int pid, int group);
    [DllImport("/usr/lib/libSystem.B.dylib", EntryPoint = "setpgid")]
    private static extern int MacSetGroup(int pid, int group);
    [DllImport("libc", EntryPoint = "getpgid")]
    private static extern int LinuxGetGroup(int pid);
    [DllImport("/usr/lib/libSystem.B.dylib", EntryPoint = "getpgid")]
    private static extern int MacGetGroup(int pid);
    [DllImport("libc", EntryPoint = "kill")]
    private static extern int LinuxKill(int group, int signal);
    [DllImport("/usr/lib/libSystem.B.dylib", EntryPoint = "kill")]
    private static extern int MacKill(int group, int signal);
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

    [DllImport("libc", EntryPoint = "unshare", SetLastError = true)]
    internal static extern int Unshare(int flags);

    [DllImport("/usr/lib/libSystem.B.dylib", EntryPoint = "fcntl")]
    private static extern int MacFcntl(int fd, int command, int minimum);

    [DllImport("/usr/lib/libSystem.B.dylib", EntryPoint = "fcntl")]
    private static extern int MacFcntlArm64(int fd, int command, nint r2, nint r3, nint r4, nint r5, nint r6, nint r7, nint minimum);

    internal static SafeFileHandle DuplicatePipeWriter(AnonymousPipeServerStream pipe, int minimum)
    {
        const int duplicate = 0; // F_DUPFD
        int source = pipe.ClientSafePipeHandle.DangerousGetHandle().ToInt32();
        int fd = OperatingSystem.IsMacOS()
            ? RuntimeInformation.ProcessArchitecture == Architecture.Arm64
                ? MacFcntlArm64(source, duplicate, 0, 0, 0, 0, 0, 0, minimum)
                : MacFcntl(source, duplicate, minimum)
            : DuplicateInheritable(source, duplicate, minimum);
        if (fd < 0)
            throw new InvalidOperationException("Could not duplicate an inheritable pipe writer.");
        pipe.DisposeLocalCopyOfClientHandle();
        return new SafeFileHandle((IntPtr)fd, ownsHandle: true);
    }

    [DllImport("libc", EntryPoint = "dup2")]
    internal static extern int LinuxDup2(int source, int target);

    [DllImport("/usr/lib/libSystem.B.dylib", EntryPoint = "dup2")]
    internal static extern int MacDup2(int source, int target);

    [DllImport("libc", EntryPoint = "gnu_get_libc_version")]
    private static extern IntPtr GetGlibcVersion();

    [DllImport("libc", EntryPoint = "waitpid", SetLastError = true)]
    private static extern int LinuxWait(int pid, out int status, int flags);

    [DllImport("/usr/lib/libSystem.B.dylib", EntryPoint = "waitpid", SetLastError = true)]
    private static extern int MacWait(int pid, out int status, int flags);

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

    internal static bool HasNoChild(int pid)
    {
        int result, error;
        do
        {
            result = OperatingSystem.IsMacOS() ? MacWait(pid, out _, 1) : LinuxWait(pid, out _, 1);
            error = Marshal.GetLastPInvokeError();
        }
        while (result == -1 && error == 4); // EINTR
        return result == -1 && error == 10; // ECHILD
    }
}
