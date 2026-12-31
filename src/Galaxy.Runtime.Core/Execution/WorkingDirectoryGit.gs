package Galaxy.Runtime.Core

import Galaxy.Base.Processes
import Galaxy.Contracts
import System
import System.IO
import System.Text.Json
import System.Threading
import System.Threading.Tasks

internal data class SessionDirectoryContext(Cwd string, GitRoot string? = nil, Repository string? = nil,
                                            HostType string? = nil, RepositoryHost string? = nil,
                                            Branch string? = nil, Pending bool = false) {
    internal func ToWire() WorkingDirectoryContext ->
        WorkingDirectoryContext{Cwd: Cwd, GitRoot: GitRoot, Repository: Repository, HostType: HostType,
            RepositoryHost: RepositoryHost, Branch: Branch, PendingGitContext: if Pending { true } else { nil }}
}

internal shared class WorkingDirectoryGit {
    internal async func RefreshAsync(engine EngineScope, target BoundExecutionTarget, cwd string,
                                    token CancellationToken) Task[SessionDirectoryContext] {
        // A nonlocal target must supply its own trusted executable and hooks directory.
        if target.Descriptor.Kind != "local" { return SessionDirectoryContext(cwd) }
        let executable = ShellResolver.FindOnPath(ShellResolver.ProbeEnvironment(engine.Knobs), "git")
        if executable == nil { return SessionDirectoryContext(cwd) }
        let github = engine.RuntimeSettings.Get("github") ?? default(JsonElement)
        let hosts = if github.ValueKind == JsonValueKind.Object && github.TryGetProperty("hosts", out let list) {
            list
        } else { default(JsonElement) }
        let hooks = Directory.CreateTempSubdirectory("galaxy-git-hooks-")
        try {
            return await ProbeAsync(GitExecution.Bind(target, executable, hooks.FullName, engine.Knobs, engine.Clock),
                cwd, token, hosts).ConfigureAwait(false)
        } finally {
            hooks.Delete()
        }
    }

    internal async func ProbeAsync(git GitRunner, cwd string, token CancellationToken,
                                  githubHosts JsonElement = default(JsonElement)) Task[SessionDirectoryContext] {
        let root = await ReadAsync(git, cwd, "rev-parse", []string{"--show-toplevel"}, token).ConfigureAwait(false)
        if root == nil || !Path.IsPathFullyQualified(root) { return SessionDirectoryContext(cwd) }
        let branch = await ReadAsync(git, cwd, "symbolic-ref", []string{"--quiet", "--short", "HEAD"}, token).ConfigureAwait(false)
        let remotes = await git.RunAsync(cwd, "config", token,
            []string{"--local", "--no-includes", "--null", "--get-regexp", "^remote\\..*\\.url$"}).ConfigureAwait(false)
        let selected = if remotes.ExitCode == 0 && !remotes.StdoutTruncated { SelectRemote(remotes.Stdout) } else { nil }
        let (repository, kind, host) = Identify(selected, githubHosts)
        return SessionDirectoryContext(cwd, root, repository, kind, host, branch)
    }

    private async func ReadAsync(git GitRunner, cwd string, command string, args []string,
                                 token CancellationToken) Task[string?] {
        let result = await git.RunAsync(cwd, command, token, args).ConfigureAwait(false)
        if result.ExitCode != 0 || result.TimedOut || result.StdoutTruncated { return nil }
        let text = result.Stdout.TrimEnd('\n', '\r')
        return if text.Length == 0 || text.IndexOfAny([]char{'\0', '\r', '\n'}) >= 0 { nil } else { text }
    }

    private func SelectRemote(output string) string? {
        var first string?
        for entry in output.Split('\0') {
            let separator = entry.IndexOf('\n')
            if separator < 0 { continue }
            let url = entry.Substring(separator + 1)
            if entry.Substring(0, separator) == "remote.origin.url" { return url }
            first ??= url
        }
        return first
    }

    private func Identify(remote string?, githubHosts JsonElement) (string?, string?, string?) {
        if remote == nil { return (nil, nil, nil) }
        if remote.IndexOfAny([]char{'\0', '\r', '\n'}) >= 0 { return (nil, nil, nil) }
        var host string
        var path string
        if remote.Contains("://", StringComparison.Ordinal) {
            if !Uri.TryCreate(remote, UriKind.Absolute, out let uri) || uri.Scheme is not ("https" or "http" or "ssh" or "git") {
                return (nil, nil, nil)
            }
            let authority = remote.Substring(remote.IndexOf("://", StringComparison.Ordinal) + 3).Split('/')[0]
            if authority.Substring(authority.LastIndexOf('@') + 1).Contains(':') { return (nil, nil, nil) }
            host = uri.Host
            path = uri.AbsolutePath.Trim('/')
        } else {
            let separator = remote.IndexOf(':')
            if separator < 0 { return (nil, nil, nil) }
            let endpoint = remote.Substring(0, separator)
            host = endpoint.Substring(endpoint.LastIndexOf('@') + 1).ToLowerInvariant()
            path = remote.Substring(separator + 1).Trim('/')
        }
        if path.EndsWith(".git", StringComparison.OrdinalIgnoreCase) { path = path.Substring(0, path.Length - 4) }
        let segments = path.Split('/')
        for segment in segments {
            if segment.Length == 0 || segment is ("." or "..") || segment.IndexOfAny([]char{'?', '#', '\\', '@'}) >= 0 {
                return (nil, nil, nil)
            }
        }
        if segments.Length == 2 && (host == "github.com" || IsConfiguredGitHubHost(host, githubHosts)) {
            return (path, "github", host)
        }
        if host == "dev.azure.com" && segments.Length == 4 && segments[2] == "_git" {
            return (segments[0] + "/" + segments[1] + "/" + segments[3], "ado", host)
        }
        if host == "ssh.dev.azure.com" && segments.Length == 4 && segments[0] == "v3" {
            return (segments[1] + "/" + segments[2] + "/" + segments[3], "ado", "dev.azure.com")
        }
        return (nil, nil, nil)
    }

    private func IsConfiguredGitHubHost(host string, configured JsonElement) bool {
        if configured.ValueKind != JsonValueKind.Array { return false }
        for entry in configured.EnumerateArray() {
            if entry.ValueKind == JsonValueKind.String && string.Equals(entry.GetString(), host, StringComparison.OrdinalIgnoreCase) {
                return true
            }
        }
        return false
    }
}
