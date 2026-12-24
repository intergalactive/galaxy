package Galaxy.Runtime.Core

import Galaxy.Base
import Galaxy.Base.Processes
import System
import System.ComponentModel
import System.Diagnostics
import System.Diagnostics.CodeAnalysis
import System.IO
import System.Threading
import System.Threading.Tasks

internal shared class ContainmentHelper {
    internal prop FileName string -> if OperatingSystem.IsWindows() { "galaxy-runtime.exe" } else { "galaxy-runtime" }

    internal func Resolve(overridePath string?, runtimeModulePath string?) (ContainmentLaunch?, string, string?) {
        let path = overridePath ?? DefaultPath(runtimeModulePath)
        if !Path.IsPathFullyQualified(path) { return (nil, path, "not found") }
        try {
            let file = Path.GetFullPath(path)
            let attributes = File.GetAttributes(file)
            let target = File.ResolveLinkTarget(file, true)?.FullName ?? file
            let targetAttributes = if target == file { attributes } else { File.GetAttributes(target) }
            if (targetAttributes & FileAttributes.Directory) != 0 { return (nil, path, "not executable") }
            let host = Environment.ProcessPath
            let comparison = if OperatingSystem.IsWindows() { StringComparison.OrdinalIgnoreCase } else { StringComparison.Ordinal }
            if host != nil && string.Equals(target, File.ResolveLinkTarget(host, true)?.FullName ?? host, comparison) {
                return (nil, path, "not executable")
            }
            let version = ProbeVersion(target)
            if version == nil { return (nil, path, "not executable") }
            if version != BuildIdentity.Version {
                return (nil, path, "version $version does not match runtime ${BuildIdentity.Version}")
            }
            return (ContainmentLaunch(target, workingDirectory: Path.GetDirectoryName(target)), path, nil)
        } catch (FileNotFoundException) {
            return (nil, path, "not found")
        } catch (DirectoryNotFoundException) {
            return (nil, path, "not found")
        } catch (Win32Exception) {
            return (nil, path, "not executable")
        } catch (IOException) {
            return (nil, path, "not executable")
        } catch (UnauthorizedAccessException) {
            return (nil, path, "not executable")
        } catch (ArgumentException) {
            return (nil, path, "not executable")
        }
    }

    @UnconditionalSuppressMessage("SingleFile", "IL3000", Justification: "An embedded native host supplies its loaded module path.")
    private func DefaultPath(runtimeModulePath string?) string {
        let module = runtimeModulePath ?? typeof(RuntimeCore).Assembly.Location
        let directory = if Path.IsPathFullyQualified(module) { Path.GetDirectoryName(module) } else { nil }
        return if directory == nil { FileName } else { Path.Combine(directory, FileName) }
    }

    private func ProbeVersion(path string) string? {
        let start = ProcessStartInfo(path)
        start.UseShellExecute = false
        start.RedirectStandardOutput = true
        start.RedirectStandardError = true
        start.RedirectStandardInput = true
        start.CreateNoWindow = true
        start.WorkingDirectory = Path.GetDirectoryName(path)!!
        start.ArgumentList.Add(ProcessContainment.SupervisorArgument)
        start.ArgumentList.Add(ProcessContainment.SupervisorVersionArgument)
        using let deadline = CancellationTokenSource(TimeSpan.FromSeconds(10))
        using let helper = Process.Start(start)
        if helper == nil { return nil }
        try {
            helper.StandardInput.Close()
            return ReadVersionReplyAsync(helper, deadline.Token).GetAwaiter().GetResult()
        } catch (OperationCanceledException) {
            return nil
        } finally {
            if !helper.HasExited {
                try { helper.Kill(entireProcessTree: true) }
                catch (InvalidOperationException) { }
            }
        }
    }

    private async func ReadVersionReplyAsync(helper Process, token CancellationToken) Task[string?] {
        // A valid reply fits in the pipe. Wait for exit first so a silent helper cannot block a pipe read.
        await helper.WaitForExitAsync(token).ConfigureAwait(false)
        if helper.ExitCode != 0 { return nil }
        let buffer = [256]char
        let read = await helper.StandardOutput.ReadBlockAsync(buffer.AsMemory(), token).ConfigureAwait(false)
        if read == buffer.Length { return nil }
        let reply = String(buffer, 0, read).TrimEnd('\r', '\n')
        let prefix = ProcessContainment.SupervisorArgument + " "
        if !reply.StartsWith(prefix, StringComparison.Ordinal) { return nil }
        let version = reply.Substring(prefix.Length)
        if version.Length == 0 { return nil }
        for c in version {
            if !char.IsAsciiLetterOrDigit(c) && c != '.' && c != '-' && c != '+' { return nil }
        }
        return version
    }
}
