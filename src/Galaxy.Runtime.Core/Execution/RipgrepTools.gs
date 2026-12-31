package Galaxy.Runtime.Core

import Galaxy.Base.Configuration
import Galaxy.Base.Strings
import Galaxy.Base.Tools
import Galaxy.Shared
import System
import System.Collections.Generic
import System.ComponentModel
import System.Globalization
import System.IO
import System.Linq
import System.Text
import System.Text.Json
import System.Threading
import System.Threading.Tasks

internal data class SearchReadRequest(Path string, Intention string, ToolCallId string) {
    internal prop Kind string -> "read"
}

internal data class RipgrepSearchPath(Spelling string, Read SearchReadRequest, Kind WorkspaceEntryKind?, Failure string? = nil)
internal data class RipgrepSearchOptions(Pattern string, Paths []string, DefaultPath bool, Mode string,
    Filter string?, Type string?, IgnoreCase bool, LineNumbers bool, Multiline bool,
    After int32?, Before int32?, Around int32?, Head int32?)

internal sealed class RipgrepTools(filesFor Func[string, IWorkspaceFiles],
    spawn Func[ExecutionSpawn, CancellationToken, Task[IExecutionProcess]],
    executable Func[string?], clock TimeProvider, authorize Func[SearchReadRequest, CancellationToken, Task[TurnToolEffect?]]?,
    tempDirectory string, environment IEnumerable[KeyValuePair[string, string]], onTarget Func[string, bool]? = nil) {

    internal const OutputLimit int32 = 1024 * 1024
    internal const DifferentTarget string = "Search paths must use the same local execution target as the working directory."
    private const NetworkPathMessage string = "UNC and Windows device search paths are not supported."

    internal async func InvokeAsync(call TurnToolCall, cwd string, token CancellationToken) Task[TurnToolEffect] {
        token.ThrowIfCancellationRequested()
        let glob = call.Name == "glob"
        var options RipgrepSearchOptions
        try {
            if call.Custom || !Handles(call.Name) { return Failure("Invalid search arguments.") }
            options = Parse(call.Input, glob)
        } catch (JsonException) { return Failure("Invalid search arguments.") }
          catch (InvalidOperationException) { return Failure("Invalid search arguments.") }
          catch (ArgumentException) { return Failure("Invalid search arguments.") }

        guard let gate = authorize else { return Denied() }
        let paths = List[RipgrepSearchPath]()
        try {
            for path in options.Paths {
                let spelling = ExpandTemp(path)
                if OperatingSystem.IsWindows() && WindowsWorkspacePath.IsNetworkOrDevice(spelling) { return Failure(NetworkPathMessage) }
                let absolute = if Path.IsPathFullyQualified(spelling) { spelling }
                    else if Path.IsPathRooted(spelling) { Path.GetFullPath(spelling, cwd) }
                    else { Path.Combine(cwd, spelling) }
                if OperatingSystem.IsWindows() && WindowsWorkspacePath.IsNetworkOrDevice(absolute) { return Failure(NetworkPathMessage) }
                if !OnTarget(Path.GetFullPath(absolute)) { return Failure(DifferentTarget) }
                let prepared = await PreparePathAsync(spelling, absolute, call.Id, glob, token).ConfigureAwait(false)
                if let denial = await gate.Invoke(prepared.Read, token).ConfigureAwait(false) { return denial }
                paths.Add(prepared)
            }
        } catch (ArgumentException) { return Failure("Invalid search path.") }

        token.ThrowIfCancellationRequested()
        let missing = List[string]()
        for path in paths {
            if let error = path.Failure { return Failure(error) }
            if path.Kind == nil { missing.Add(path.Spelling) }
            else if path.Kind is not (WorkspaceEntryKind.Directory or WorkspaceEntryKind.File) {
                return Failure("Search paths must be regular files or directories.")
            }
        }
        let warning = if missing.Count == 0 { "" } else { InterfaceStrings.Format("S08-061",
            []StringSlot{StringSlot("joined paths", string.Join(", ", missing))}) }
        let _ = paths.RemoveAll(path -> path.Kind == nil)
        if paths.Count == 0 { return Failure("No search paths exist." + warning) }
        // Ripgrep's overrides do not filter explicitly named files or roots.
        let _ = paths.RemoveAll(path -> IsGitMetadata(path.Read.Path))
        if paths.Count == 0 { return Shape(glob, 1, "", "", nil, warning) }
        guard let ripgrep = executable() else { return Failure("The ripgrep executable is unavailable.") }
        let argv = List[string]{ripgrep, "--no-config", "--color", "never"}
        if glob {
            argv.AddRange([]string{"--files", "--hidden", "--glob", options.Pattern.Replace('\\', '/')})
        } else {
            argv.Add("--no-heading")
            switch options.Mode {
                case "files_with_matches": argv.Add("--files-with-matches")
                case "count": argv.Add("--count")
                default: {
                    if options.Around != nil { AddNumber(argv, "-C", options.Around) }
                    else {
                        AddNumber(argv, "-A", options.After)
                        AddNumber(argv, "-B", options.Before)
                    }
                    if options.LineNumbers { argv.Add("-n") }
                }
            }
            if options.IgnoreCase { argv.Add("-i") }
            if options.Multiline { argv.Add("-U") }
            else if !NamesCarriageReturn(options.Pattern) { argv.Add("--crlf") }
            if let type = options.Type { argv.AddRange([]string{"--type", type}) }
            if let filter = options.Filter { argv.AddRange([]string{"--glob", filter}) }
            if options.Mode == "content" { AddNumber(argv, "--max-count", options.Head) }
            argv.Add("--hidden")
        }
        argv.AddRange([]string{"--glob", "!**/.git"})
        if !glob { argv.Add("--with-filename") }
        if OperatingSystem.IsWindows() && options.DefaultPath { argv.AddRange([]string{"--path-separator", "/"}) }
        argv.Add("--")
        if !glob { argv.Add(options.Pattern) }
        for path in paths { argv.Add(if path.Spelling == "-" { "./-" } else { path.Spelling }) }

        using let timer = CancellationTokenSource(TimeSpan.FromSeconds(20), clock)
        using let limit = CancellationTokenSource()
        using let deadline = CancellationTokenSource.CreateLinkedTokenSource(token, timer.Token, limit.Token)
        try {
            let (exit, stdout, stderr) = await RunAsync(ExecutionSpawn(argv, cwd, environment), limit, deadline.Token).ConfigureAwait(false)
            deadline.Token.ThrowIfCancellationRequested()
            return Shape(glob, exit, stdout, stderr, if options.Mode == "content" { nil } else { options.Head }, warning)
        } catch (OperationCanceledException) {
            token.ThrowIfCancellationRequested()
            if limit.IsCancellationRequested {
                return Failure("Ripgrep search exceeded its output limit. Narrow the search and try again." + warning)
            }
            if !timer.IsCancellationRequested { rethrow }
            return TurnToolEffect("Ripgrep search timed out after 20 seconds." + warning, TurnToolResult.Timeout)
        } catch (IOException) {
            token.ThrowIfCancellationRequested()
            return Failure("Could not execute ripgrep." + warning)
        } catch (Win32Exception) {
            token.ThrowIfCancellationRequested()
            return Failure("Could not execute ripgrep." + warning)
        } catch (PlatformNotSupportedException) { return Failure("Ripgrep execution is unavailable." + warning) }
    }

    private func OnTarget(path string) bool -> onTarget?.Invoke(path) ?? true

    private async func PreparePathAsync(spelling string, absolute string, callId string, glob bool,
                                       token CancellationToken) Task[RipgrepSearchPath] {
        var path = absolute
        var kind WorkspaceEntryKind? = nil
        var failure string? = nil
        try {
            let files = filesFor(absolute)
            let canonical = if let local = files as IWorkspaceLocalPaths {
                await local.RealPathWithoutNetworkAsync(absolute, token).ConfigureAwait(false)
            } else { await files.RealPathAsync(absolute, token).ConfigureAwait(false) }
            if canonical == nil || (OperatingSystem.IsWindows() && WindowsWorkspacePath.IsNetworkOrDevice(canonical)) {
                failure = NetworkPathMessage
            } else if !OnTarget(canonical) { failure = DifferentTarget }
            else {
                path = canonical
                let stat = await files.StatAsync(path, token).ConfigureAwait(false)
                kind = stat?.Kind
            }
        } catch (FileNotFoundException) { }
          catch (DirectoryNotFoundException) { }
          catch (ArgumentException) { failure = "Invalid search path." }
          catch (WorkspaceNetworkPathException) { failure = NetworkPathMessage }
          catch (IOException) { failure = "Could not resolve a search path." }
          catch (UnauthorizedAccessException) { failure = "Could not resolve a search path." }
        let intention = if glob { "Search for files matching pattern in: $path" }
            else if kind == WorkspaceEntryKind.Directory { "Search in directory: $path" }
            else if kind == WorkspaceEntryKind.File { "Search in file: $path" }
            else { "Search in path: $path" }
        return RipgrepSearchPath(spelling, SearchReadRequest(path, intention, callId), kind, failure)
    }

    private func ExpandTemp(path string) string {
        if path == "$$TMPDIR" { return tempDirectory }
        if path.StartsWith("$$TMPDIR/", StringComparison.Ordinal) ||
            (OperatingSystem.IsWindows() && path.StartsWith("$$TMPDIR\\", StringComparison.Ordinal)) {
            return Path.Join(tempDirectory, path.Substring(8))
        }
        return path
    }

    private async func RunAsync(request ExecutionSpawn, limit CancellationTokenSource,
                                token CancellationToken) Task[(int32, string, string)] {
        let process = await spawn(request, token).ConfigureAwait(false)
        let drains = List[Task]()
        try {
            process.StandardInput.Dispose()
            using let output = StreamReader(process.StandardOutput, Encoding.UTF8, false, leaveOpen: true)
            using let error = StreamReader(process.StandardError, Encoding.UTF8, false, leaveOpen: true)
            let stdout = ReadBoundedAsync(output, limit, token)
            drains.Add(stdout)
            let stderr = ReadBoundedAsync(error, limit, token)
            drains.Add(stderr)
            let exit = process.WaitForExitAsync(token)
            drains.Add(exit)
            await Task.WhenAll(drains).WaitAsync(token).ConfigureAwait(false)
            token.ThrowIfCancellationRequested()
            return (await exit.ConfigureAwait(false), await stdout.ConfigureAwait(false), await stderr.ConfigureAwait(false))
        } finally {
            try {
                if token.IsCancellationRequested { await process.KillTreeAsync().ConfigureAwait(false) }
            } finally {
                try { await process.DisposeAsync().ConfigureAwait(false) }
                finally {
                    try { await Task.WhenAll(drains).ConfigureAwait(false) }
                    catch (Exception) { }
                }
            }
        }
    }

    private async func ReadBoundedAsync(reader StreamReader, limit CancellationTokenSource, token CancellationToken) Task[string] {
        let buffer = [4096]char
        let output = StringBuilder()
        for {
            let count = await reader.ReadAsync(buffer.AsMemory(), token).ConfigureAwait(false)
            if count == 0 { return output.ToString() }
            if count > OutputLimit - output.Length {
                limit.Cancel()
                return ""
            }
            let _ = output.Append(buffer, 0, count)
        }
    }

    shared {
        internal func Handles(name string?) bool -> name is ("grep" or "rg" or "glob")

        internal func Denied() TurnToolEffect -> TurnToolEffect(InterfaceStrings.Format("S09-003"), TurnToolResult.Denied)

        private func Failure(text string) TurnToolEffect -> TurnToolEffect(text, TurnToolResult.Failure)

        private func IsGitMetadata(path string) bool {
            let comparison = if OperatingSystem.IsWindows() { StringComparison.OrdinalIgnoreCase } else { StringComparison.Ordinal }
            return path.Split(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar)
                .Any(part -> string.Equals(part, ".git", comparison))
        }

        internal func ResolveExecutable(directory string?, explicitRoot bool, path string?) string? {
            let name = BundledSearchBinaries.RipgrepName
            if directory != nil {
                let bundled = Path.Combine(directory, name)
                if BundledSearchBinaries.IsExecutableFile(bundled) { return bundled }
            }
            if explicitRoot || path == nil { return nil }
            for entry in path.Split(Path.PathSeparator) {
                let candidate = if OperatingSystem.IsWindows() { entry.Trim('"') } else { entry }
                if !Path.IsPathFullyQualified(candidate) { continue }
                if OperatingSystem.IsWindows() && WindowsWorkspacePath.IsNetworkOrDevice(candidate) { continue }
                let binary = Path.Combine(candidate, name)
                if BundledSearchBinaries.IsExecutableFile(binary) { return binary }
            }
            return nil
        }

        private func Parse(input string, glob bool) RipgrepSearchOptions {
            let args = ToolArgumentJson.Parse(input)
            let pattern = Text(args, "pattern") ?? throw ArgumentException("Expected a pattern.")
            let hasPaths = args.TryGetProperty("paths", out let value)
            let paths = if !hasPaths { []string{"."} }
                else if value.ValueKind == JsonValueKind.Array { value.EnumerateArray().Select(PathText).ToArray() }
                else { []string{PathText(value)} }
            if paths.Length == 0 || (glob && pattern.Length == 0) { throw ArgumentException("Empty search input.") }
            let mode = if glob { "files_with_matches" } else { Text(args, "output_mode") ?? "files_with_matches" }
            if mode is not ("content" or "files_with_matches" or "count") { throw ArgumentException("Invalid output mode.") }
            return if glob { RipgrepSearchOptions(pattern, paths, !hasPaths, mode, nil, nil, false, false, false, nil, nil, nil, nil) }
                else { RipgrepSearchOptions(pattern, paths, !hasPaths, mode, Text(args, "glob"), NormalizeType(Text(args, "type")),
                    Flag(args, "-i", "i"), Flag(args, "-n", "n"), Flag(args, "multiline", "multiline"),
                    Number(args, "-A", "A"), Number(args, "-B", "B"), Number(args, "-C", "C"),
                    Number(args, "head_limit", "head_limit")) }
        }

        private func Text(args JsonElement, name string) string? ->
            if args.TryGetProperty(name, out let field) { RequiredText(field) } else { nil }

        private func RequiredText(field JsonElement) string {
            let text = field.GetString()
            if text == nil || text.Contains('\0') { throw ArgumentException("Invalid search text.") }
            return text
        }

        private func PathText(field JsonElement) string {
            let path = RequiredText(field)
            if path.Length == 0 { throw ArgumentException("Empty search path.") }
            return path
        }

        private func Flag(args JsonElement, name string, alias string) bool ->
            if args.TryGetProperty(name, out let value) { value.GetBoolean() }
            else if args.TryGetProperty(alias, out let alternate) { alternate.GetBoolean() } else { false }

        private func Number(args JsonElement, name string, alias string) int32? {
            let field = if args.TryGetProperty(name, out let value) { value }
                else if args.TryGetProperty(alias, out let alternate) { alternate } else { return nil }
            if !field.TryGetInt32(out let result) || result < 0 { throw ArgumentException("Invalid search limit.") }
            return result
        }

        private func NormalizeType(type string?) string? -> switch type {
            case "tsx": "ts"
            case "jsx" or "mjs" or "cjs": "js"
            default: type
        }

        private func AddNumber(argv List[string], option string, number int32?) {
            if let n = number { argv.AddRange([]string{option, n.ToString(CultureInfo.InvariantCulture)}) }
        }

        private func NamesCarriageReturn(pattern string) bool {
            if pattern.Contains('\r') { return true }
            var i = 0
            while i < pattern.Length - 1 {
                if pattern[i] != '\\' {
                    i++
                    continue
                }
                i++
                let kind = pattern[i]
                i++
                if kind == 'r' { return true }
                if kind is not ('x' or 'u' or 'U') { continue }
                let length = if kind == 'x' { 2 } else if kind == 'u' { 4 } else { 8 }
                let brace = i < pattern.Length && pattern[i] == '{'
                let start = if brace { i + 1 } else { i }
                let end = if brace { pattern.IndexOf('}', start) } else { i + length }
                if end > start && end <= pattern.Length &&
                    int32.TryParse(pattern.AsSpan(start, end - start), NumberStyles.AllowHexSpecifier,
                        CultureInfo.InvariantCulture, out let code) && code == 13 { return true }
            }
            return false
        }

        private func Shape(glob bool, exit int32, stdout string, stderr string, limit int32?, warning string) TurnToolEffect {
            let output = if stdout.EndsWith("\r\n", StringComparison.Ordinal) { stdout.Substring(0, stdout.Length - 2) }
                else if stdout.EndsWith('\n') { stdout.Substring(0, stdout.Length - 1) } else { stdout }
            let errors = stderr.Split('\n', StringSplitOptions.RemoveEmptyEntries)
                .Select(line -> line.TrimEnd('\r')).Where(line -> line.Length != 0).ToArray()
            if exit != 0 && exit != 1 && output.Length == 0 {
                return Failure("Ripgrep search failed." +
                    (if errors.Length != 0 { "\n" + ErrorPreview(errors) } else { "" }) + warning)
            }
            let result = if output.Length == 0 {
                InterfaceStrings.Format(if exit == 1 { if glob { "S08-057" } else { "S08-056" } }
                    else if glob { "S08-059" } else { "S08-058" })
            } else if let head = limit { string.Join("\n", output.Split('\n').Take(head)).TrimEnd('\r') }
            else { output }
            let partial = if output.Length != 0 && errors.Length != 0 {
                "\n\n(Warning: Partial search results after ripgrep errors:\n" + ErrorPreview(errors) + ")"
            } else if output.Length != 0 && exit != 0 && exit != 1 {
                "\n\n(Warning: Partial search results after ripgrep exited with code $exit.)"
            } else { "" }
            return TurnToolEffect(result + warning + partial, TurnToolResult.Success)
        }

        private func ErrorPreview(errors []string) string ->
            string.Join("\n", errors.Take(3)) + (if errors.Length > 3 { "\n... and ${errors.Length - 3} more" } else { "" })
    }
}
