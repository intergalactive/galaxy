package Galaxy.Runtime.Core

import Galaxy.Base.Configuration
import Galaxy.Base.Processes
import Galaxy.Base.Strings
import Galaxy.Contracts
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.ComponentModel
import System.Globalization
import System.IO
import System.Numerics
import System.Runtime.ExceptionServices
import System.Runtime.InteropServices
import System.Text
import System.Text.Json
import System.Threading
import System.Threading.Tasks

internal enum ShellKind { Bash, PowerShell }

internal data class ShellOptions(NonInteractive bool? = nil,
                                 ProcessFlags ImmutableArray[string]? = nil,
                                 ToolFlags ImmutableArray[string]? = nil,
                                 SecretNames ImmutableArray[string]? = nil,
                                 LogShells bool? = nil) {
    internal func Overlay(change ShellOptions) ShellOptions ->
        ShellOptions(change.NonInteractive ?? NonInteractive, change.ProcessFlags ?? ProcessFlags,
                     change.ToolFlags ?? ToolFlags, change.SecretNames ?? SecretNames, change.LogShells ?? LogShells)

    internal func Flags(kind ShellKind, tool bool) ImmutableArray[string] ->
        (if tool { ToolFlags } else { nil }) ?? ProcessFlags ??
        (if kind == ShellKind.PowerShell { ImmutableArray.Create("-NoLogo") } else { ImmutableArray[string].Empty })

    shared {
        internal prop PlatformShell ShellKind -> if OperatingSystem.IsWindows() { ShellKind.PowerShell } else { ShellKind.Bash }

        internal func Read(options JsonElement, kind ShellKind) ShellOptions {
            let profile bool? = if options.TryGetProperty("shellInitProfile", out let value) {
                if value.ValueKind != JsonValueKind.String { throw Invalid("shellInitProfile") }
                switch value.GetString() {
                    case "none": false
                    case "non-interactive": true
                    default: throw Invalid("shellInitProfile")
                }
            } else { nil }
            let log bool? = if options.TryGetProperty("logInteractiveShells", out let logValue) {
                switch logValue.ValueKind {
                    case JsonValueKind.True: true
                    case JsonValueKind.False: false
                    case JsonValueKind.Null: nil
                    default: throw Invalid("logInteractiveShells")
                }
            } else { nil }
            return ShellOptions(profile, ReadFlags(options, "shellProcessFlags", kind),
                                ReadFlags(options, "shellToolProcessFlags", kind), ReadNames(options), log)
        }

        private func ReadNames(options JsonElement) ImmutableArray[string]? {
            if !options.TryGetProperty("secretEnvVarNames", out let value) || value.ValueKind == JsonValueKind.Null { return nil }
            if value.ValueKind != JsonValueKind.Array { throw Invalid("secretEnvVarNames") }
            let result = ImmutableArray.CreateBuilder[string]()
            for name in value.EnumerateArray() {
                if name.ValueKind != JsonValueKind.String { throw Invalid("secretEnvVarNames") }
                result.Add(name.GetString()!!)
            }
            return result.ToImmutable()
        }

        private func ReadFlags(options JsonElement, name string, kind ShellKind) ImmutableArray[string]? {
            if !options.TryGetProperty(name, out let value) { return nil }
            if value.ValueKind != JsonValueKind.Array { throw Invalid(name) }
            let allowed = if kind == ShellKind.Bash { "-f" } else { "-NoLogo" }
            let comparison = if kind == ShellKind.Bash { StringComparison.Ordinal } else { StringComparison.OrdinalIgnoreCase }
            let result = ImmutableArray.CreateBuilder[string]()
            for flag in value.EnumerateArray() {
                if flag.ValueKind != JsonValueKind.String || !string.Equals(flag.GetString(), allowed, comparison) || result.Count != 0 {
                    throw Invalid(name)
                }
                result.Add(allowed)
            }
            return result.ToImmutable()
        }

        internal func Invalid(name string) StructuredRequestException ->
            SessionCreate.Invalid(InterfaceStrings.Format(StringKeys.S08_181, []StringSlot{StringSlot("name value", name)}))
    }
}

internal data class PowerShellInstallation(Path string, Home string)

// S08-180: no verified PowerShell 7.x executable on the shell target.
internal sealed class PowerShellUnavailableException(cause Exception? = nil)
    : Exception(InterfaceStrings.Format(StringKeys.S08_180), cause)

internal sealed class ShellResolver {
    private let gate object = Object()
    private let verified Dictionary[string, PowerShellInstallation] = Dictionary[string, PowerShellInstallation](StringComparer.Ordinal)
    private var nextShell BigInteger

    internal func AllocateId() string {
        lock gate {
            let id = nextShell.ToString(CultureInfo.InvariantCulture)
            nextShell += BigInteger.One
            return id
        }
    }

    internal func AllocatePast(id string) {
        if BigInteger.TryParse(id, NumberStyles.None, CultureInfo.InvariantCulture, out let numeric) {
            lock gate { if numeric >= nextShell { nextShell = numeric + BigInteger.One } }
        }
    }

    internal func Bash(knobs EnvironmentKnobRegistry, isExecutable Func[string, bool]? = nil) string {
        let executable = isExecutable ?? Func[string, bool](IsExecutable)
        let configured = knobs.ReadBashPath()
        if configured != nil && executable.Invoke(configured) { return configured }
        for path in []string{"/bin/bash", "/usr/bin/bash", "/usr/local/bin/bash", "/run/current-system/sw/bin/bash"} {
            if executable.Invoke(path) { return path }
        }
        throw FileNotFoundException(InterfaceStrings.Format(StringKeys.S08_184))
    }

    internal func PowerShellAsync(target BoundExecutionTarget, path string?, cwd string,
                                  environment ImmutableArray[KeyValuePair[string, string]],
                                  clock TimeProvider, token CancellationToken) Task[PowerShellInstallation] ->
        VerifyAsync(target, path, cwd, environment, clock, LaunchProbeBound, token)

    // Optional and never a startup prerequisite; launches verify independently.
    internal async func PrewarmAsync(target BoundExecutionTarget, path string?, cwd string,
                                     environment ImmutableArray[KeyValuePair[string, string]],
                                     clock TimeProvider, token CancellationToken) Task[bool] {
        try {
            let _ = await VerifyAsync(target, path, cwd, environment, clock, PrewarmBound, token).ConfigureAwait(false)
            return true
        } catch (PowerShellUnavailableException) { return false }
    }

    private async func VerifyAsync(target BoundExecutionTarget, path string?, cwd string,
                                   environment ImmutableArray[KeyValuePair[string, string]],
                                   clock TimeProvider, bound TimeSpan, token CancellationToken) Task[PowerShellInstallation] {
        token.ThrowIfCancellationRequested()
        let executable = path ?? throw PowerShellUnavailableException()
        let key = TargetKey(target.Descriptor, executable)
        lock gate { if verified.TryGetValue(key, out let known) { return known } }
        using let timer = CancellationTokenSource(bound, clock)
        using let deadline = CancellationTokenSource.CreateLinkedTokenSource(token, timer.Token)
        var result PowerShellInstallation? = nil
        try {
            result = await ProbeAsync(target, executable, cwd, environment, clock, deadline.Token).ConfigureAwait(false)
        } catch (ex OperationCanceledException) {
            if !timer.IsCancellationRequested || token.IsCancellationRequested { rethrow }
            throw PowerShellUnavailableException(ex)
        } catch (ex IOException) { throw PowerShellUnavailableException(ex) }
          catch (ex Win32Exception) { throw PowerShellUnavailableException(ex) }
        let confirmed = result ?? throw PowerShellUnavailableException()
        lock gate {
            if verified.TryGetValue(key, out let known) { return known }
            verified.Add(key, confirmed)
            return confirmed
        }
    }

    private async func ProbeAsync(host BoundExecutionTarget, path string, cwd string,
                                  environment ImmutableArray[KeyValuePair[string, string]],
                                  clock TimeProvider, token CancellationToken) Task[PowerShellInstallation?] {
        let request = ExecutionSpawn.ForShell([]string{path, "-NoProfile", "-NonInteractive", "-Command",
            "$$PSVersionTable.PSVersion.Major; $$PSHOME"}, cwd, environment, clock)
        let process = await host.SpawnAsync(request, token).ConfigureAwait(false)
        var result PowerShellInstallation? = nil
        var pending Task? = nil
        var probeFailure Exception? = nil
        try {
            let stderr = process.StandardError
            using let stdout = StreamReader(process.StandardOutput, leaveOpen: true)
            let output = stdout.ReadToEndAsync(token)
            let streams = Task.WhenAll(output, DiscardAsync(stderr, token))
            pending = streams
            let code = await process.WaitForExitAsync(token).ConfigureAwait(false)
            await streams.WaitAsync(token).ConfigureAwait(false)
            let text = await output.ConfigureAwait(false)
            let lines = text.Trim().Split('\n')
            // Require exactly major 7: neither an older engine nor a later major is accepted.
            if code == 0 && lines.Length == 2 && !string.IsNullOrWhiteSpace(lines[1]) &&
                int32.TryParse(lines[0].Trim(), NumberStyles.None, CultureInfo.InvariantCulture, out let major) && major == 7 {
                result = PowerShellInstallation(path, lines[1].Trim())
            }
        } catch (ex Exception) {
            probeFailure = ex
        }
        if probeFailure != nil && pending != nil { ShellProcessTasks.ObserveFault(pending) }
        try { await process.DisposeAsync().ConfigureAwait(false) }
        catch (ex Exception) {
            throw ContainmentCleanupUnconfirmedException(
                probeFailure ?? InvalidOperationException("PowerShell probe could not confirm cleanup."), ex)
        }
        if probeFailure != nil { ExceptionDispatchInfo.Throw(probeFailure) }
        return result
    }

    private async func DiscardAsync(stderr Stream, token CancellationToken) Task {
        await stderr.CopyToAsync(Stream.Null, token).ConfigureAwait(false)
    }

    shared {
        internal func ProbeEnvironment(knobs EnvironmentKnobRegistry) ImmutableArray[KeyValuePair[string, string]] {
            let result = ImmutableArray.CreateBuilder[KeyValuePair[string, string]]()
            if let path = knobs.ReadExact("PATH") {
                result.Add(KeyValuePair[string, string]("PATH", path))
            }
            if OperatingSystem.IsWindows() {
                if let root = Path.GetDirectoryName(Environment.SystemDirectory) {
                    result.Add(KeyValuePair[string, string]("SystemRoot", root))
                }
            }
            return result.ToImmutable()
        }

        internal prop LaunchProbeBound TimeSpan -> TimeSpan.FromSeconds(40)
        internal prop PrewarmBound TimeSpan -> TimeSpan.FromSeconds(5)

        // The first pwsh on PATH. Windows PowerShell and other shells are never candidates.
        internal func FindPowerShell(environment ImmutableArray[KeyValuePair[string, string]]) string? ->
            FindOnPath(environment, "pwsh")

        internal func FindOnPath(environment ImmutableArray[KeyValuePair[string, string]], executable string) string? {
            let windows = OperatingSystem.IsWindows()
            let name = if windows { executable + ".exe" } else { executable }
            let comparison = if windows { StringComparison.OrdinalIgnoreCase } else { StringComparison.Ordinal }
            for entry in environment {
                if !string.Equals(entry.Key, "PATH", comparison) { continue }
                for value in entry.Value.Split(Path.PathSeparator) {
                    let directory = PathEntry(value, windows)
                    if !Path.IsPathFullyQualified(directory) { continue }
                    let path = Path.Combine(directory, name)
                    if IsExecutable(path) { return path }
                }
            }
            return nil
        }

        // Windows permits quoting a PATH entry, for example "C:\Program Files\PowerShell\7".
        internal func PathEntry(value string, windows bool) string ->
            if windows && value.Length >= 2 && value[0] == '"' && value[^1] == '"' { value.Substring(1, value.Length - 2) }
            else { value }

        private func TargetKey(target ExecutionTargetDescriptor, path string) string {
            let key = StringBuilder()
            KeyPart(key, target.Kind)
            KeyPart(key, target.Engine)
            KeyPart(key, target.Container)
            KeyPart(key, target.User)
            KeyPart(key, target.Workdir)
            if let env = target.Env {
                let names = List[string](env.Keys)
                names.Sort(StringComparer.Ordinal)
                for name in names {
                    KeyPart(key, name)
                    KeyPart(key, env[name])
                }
            }
            KeyPart(key, path)
            return key.ToString()
        }

        private func KeyPart(key StringBuilder, value string?) {
            let _ = key.Append(value?.Length ?? -1).Append(':').Append(value)
        }

        private func IsExecutable(path string) bool {
            if !Path.IsPathFullyQualified(path) || !File.Exists(path) { return false }
            if OperatingSystem.IsWindows() { return true }
            let native = Marshal.StringToCoTaskMemUTF8(path)
            try {
                // X_OK with AT_EACCESS, using each platform's AT_FDCWD and AT_EACCESS values.
                if OperatingSystem.IsMacOS() { return MacAccess(-2, native, 1, 0x10) == 0 }
                return LinuxAccess(-100, native, 1, 0x200) == 0
            } finally { Marshal.FreeCoTaskMem(native) }
        }

        @DllImport("libc", EntryPoint: "faccessat")
        private func LinuxAccess(directory int32, path nint, mode int32, flags int32) int32;
        @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "faccessat")
        private func MacAccess(directory int32, path nint, mode int32, flags int32) int32;
    }
}

internal shared class ShellCommand {
    internal func Argv(kind ShellKind, executable string, flags ImmutableArray[string], command string) ImmutableArray[string] {
        let args = ImmutableArray.CreateBuilder[string]()
        args.Add(executable)
        if kind == ShellKind.Bash {
            args.Add("--norc")
            args.Add("--noprofile")
            args.AddRange(flags)
            args.Add("-c")
            args.Add(command)
        } else {
            args.Add("-NoProfile")
            args.AddRange(flags)
            args.Add("-NonInteractive")
            args.Add("-Command")
            args.Add(Wrap(command))
        }
        return args.ToImmutable()
    }

    private func Wrap(command string) string {
        let encoded = Convert.ToBase64String(Encoding.UTF8.GetBytes(command))
        // PowerShell 7.0 and 7.1 have no PSStyle.
        return "[Console]::OutputEncoding = [Text.UTF8Encoding]::new($$false); " +
            "if ($$null -ne $$PSStyle) { $$PSStyle.OutputRendering = 'PlainText' }; " +
            "function Clear-Host {}; $$global:LASTEXITCODE = $$null; " +
            "try { & ([scriptblock]::Create([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('" +
            encoded + "')))); $$__galaxyOk = $$? } " +
            "catch { $$__galaxyOk = $$false; [Console]::Error.WriteLine($$_.ToString()) }; " +
            // Let the console host finish the successful pipeline normally, as it
            // does for the probe. Do not throw an exit from an unwinding finally.
            "if (!$$__galaxyOk) { " +
            "if ($$LASTEXITCODE -is [int] -and $$LASTEXITCODE -ne 0) { exit $$LASTEXITCODE }; exit 1 }"
    }
}
