package Galaxy.Runtime.Core

import Galaxy.Base.Configuration
import Galaxy.Base.Redaction
import Galaxy.Base.Strings
import System
import System.Collections
import System.Collections.Generic
import System.Collections.Immutable
import System.Diagnostics.CodeAnalysis
import System.Globalization
import System.IO
import System.Runtime.InteropServices
import System.Text

// The baked shell-session environment.
internal data class ShellEnvironmentRequest(SessionId string, Kind ShellKind, Windows bool,
                                            SecretNames ImmutableArray[string], KeepBashEnv bool,
                                            RipgrepDirectory string?, UseBuiltinRipgrep string?)

internal data class ShellEnvironmentResult(Variables ImmutableArray[KeyValuePair[string, string]],
                                           Warnings ImmutableArray[string], Secrets ImmutableArray[string])

internal shared class ShellEnvironment {
    private let strictUnicode UTF8Encoding = UTF8Encoding(false, true)

    // Canonical secret variables; GitHub tokens are listed separately.
    private let canonicalSecrets []string = []string{
        "ANTHROPIC_API_KEY", "OPENAI_API_KEY", "OPENAI_BASE_URL",
        "AZURE_OPENAI_API_KEY", "AZURE_OPENAI_API_ENDPOINT", "AZURE_OPENAI_KEY_VAULT_URI",
        "AZURE_OPENAI_KEY_VAULT_SECRET_NAME", "OPENROUTER_API_KEY", "COPILOT_GITHUB_TOKEN",
        "GEMINI_API_KEY", "GOOGLE_API_KEY"}

    // Registered for redaction as well as removed; other GALAXY_PROVIDER_* settings are only removed.
    private let registeredProviderSettings []string = []string{
        "GALAXY_PROVIDER_API_KEY", "GALAXY_PROVIDER_API_KEY_COMMAND", "GALAXY_PROVIDER_BEARER_TOKEN",
        "GALAXY_PROVIDER_HEADERS"}

    private let githubTokens []string = []string{
        "GITHUB_TOKEN", "GH_TOKEN", "GITHUB_PERSONAL_ACCESS_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN"}

    private let blockedPrefixes []string = []string{"GALAXY_PROVIDER_", "OTEL_", "GALAXY_OTEL_"}

    private let blockedNames []string = []string{"ELECTRON_RUN_AS_NODE", "GALAXY_ASKPASS_ENDPOINT"}

    private let gitConfig [](string, string) = [](string, string){
        ("safe.bareRepository", "explicit"), ("credential.interactive", "never"), ("core.fsmonitor", "")}

    // The live process environment, read through the sanctioned seam; never a startup snapshot.
    internal func ReadProcess() IReadOnlyList[KeyValuePair[string, string]] {
        let result = List[KeyValuePair[string, string]]()
        let entries = OperationalKnobEnvironment.ReadChildEnvironment().GetEnumerator()
        while entries.MoveNext() {
            if entries.Key is string name && entries.Value is string value {
                result.Add(KeyValuePair[string, string](name, value))
            }
        }
        return result
    }

    // <root>/ripgrep/bin/<platform>-<arch>, probed beside the runtime library.
    internal func BundledRipgrepDirectory(root string) string? {
        let platform = if OperatingSystem.IsWindows() { "win32" } else if OperatingSystem.IsMacOS() { "darwin" }
            else if RuntimeInformation.RuntimeIdentifier.Contains("musl", StringComparison.OrdinalIgnoreCase) { "linuxmusl" }
            else { "linux" }
        let arch = switch RuntimeInformation.ProcessArchitecture {
            case Architecture.X64: "x64"
            case Architecture.Arm64: "arm64"
            default: ""
        }
        if arch == "" { return nil }
        let directory = Path.Combine(root, "ripgrep", "bin", "$platform-$arch")
        return ExistingRipgrepDirectory(directory)
    }

    internal func ExistingRipgrepDirectory(directory string?) string? ->
        if directory != nil && Directory.Exists(directory) { directory } else { nil }

    @UnconditionalSuppressMessage("SingleFile", "IL3000", Justification: "Native hosts supply the loaded module path; a PATH-only install has no bundle root.")
    internal func RuntimeRipgrepDirectory(runtimeModulePath string?) string? {
        let module = runtimeModulePath ?? typeof(RuntimeCore).Assembly.Location
        if !Path.IsPathFullyQualified(module) { return nil }
        guard let root = Path.GetDirectoryName(module) else { return nil }
        return BundledRipgrepDirectory(root)
    }

    internal func Build(source IEnumerable[KeyValuePair[string, string]], request ShellEnvironmentRequest) ShellEnvironmentResult {
        let windows = request.Windows
        let warnings = ImmutableArray.CreateBuilder[string]()
        let secrets = ImmutableArray.CreateBuilder[string]()
        // Step 1: drop entries that are not valid UTF-8 text, then fold Windows case aliases.
        let chosen = Dictionary[string, KeyValuePair[string, string]](StringComparer.Ordinal)
        let collided = SortedSet[string](StringComparer.Ordinal)
        for entry in source {
            if !ValidName(entry.Key, windows) || !ValidText(entry.Value, windows) { continue }
            if IsSensitive(entry.Key, request.SecretNames) { Register(secrets, entry.Value) }
            let key = EnvironmentSnapshot.CanonicalKey(entry.Key, windows)
            if chosen.TryGetValue(key, out let existing) {
                let _ = collided.Add(key)
                if string.CompareOrdinal(entry.Key, existing.Key) >= 0 { continue }
            }
            chosen[key] = entry
        }
        for key in collided {
            warnings.Add(ShellDiagnosticStrings.EnvironmentCollision(key))
        }
        // Step 3: remove blocked names. Matching ignores case, so it can only remove more.
        let variables = List[KeyValuePair[string, string]]()
        for key, entry in chosen {
            if IsBlocked(key, request.SecretNames) { continue }
            variables.Add(KeyValuePair[string, string](key, entry.Value))
        }
        variables.Sort((left, right) -> string.CompareOrdinal(left.Key, right.Key))
        // Step 4.
        Set(variables, "GALAXY_AGENT", "1", windows)
        let tempIndex = Find(variables, "TMPDIR", windows)
        if !MatchesAny("TMPDIR", request.SecretNames) &&
            (tempIndex < 0 || !UsableTemp(variables[tempIndex].Value, windows)) {
            let runtimeTemp = Path.GetTempPath()
            let temp = if !OperatingSystem.IsWindows() &&
                (!ValidText(runtimeTemp, false) || !UsableTemp(runtimeTemp, false)) { "/tmp" }
                else { runtimeTemp }
            if temp != "" {
                var trimmed = temp
                for {
                    let next = Path.TrimEndingDirectorySeparator(trimmed)
                    if next == trimmed { break }
                    trimmed = next
                }
                Set(variables, "TMPDIR", trimmed, windows)
            }
        }
        Set(variables, "GALAXY_AGENT_SESSION_ID", request.SessionId, windows)
        // Step 5: append after any GIT_CONFIG_COUNT entries the user already exported.
        let countIndex = Find(variables, "GIT_CONFIG_COUNT", windows)
        var existing = 0
        if countIndex >= 0 && (!int32.TryParse(variables[countIndex].Value, NumberStyles.None,
                                              CultureInfo.InvariantCulture, out existing) || existing > 1000000) {
            existing = 0
        }
        for i in 0 ... gitConfig.Length {
            let (name, value) = gitConfig[i]
            Set(variables, "GIT_CONFIG_KEY_${existing + i}", name, windows)
            Set(variables, "GIT_CONFIG_VALUE_${existing + i}", value, windows)
        }
        Set(variables, "GIT_CONFIG_COUNT", "${existing + gitConfig.Length}", windows)
        Set(variables, "GIT_OPTIONAL_LOCKS", "0", windows)
        Set(variables, "GIT_TERMINAL_PROMPT", "0", windows)
        Set(variables, "GCM_INTERACTIVE", "Never", windows)
        Set(variables, "GIT_ASKPASS", "", windows)
        Set(variables, "SSH_ASKPASS", "", windows)
        // Step 6.
        if request.Kind == ShellKind.Bash && !request.KeepBashEnv {
            let index = Find(variables, "BASH_ENV", windows)
            if index >= 0 { variables.RemoveAt(index) }
        }
        if request.Kind == ShellKind.PowerShell { Set(variables, "POWERSHELL_UPDATECHECK", "Off", windows) }
        // Step 7.
        if let directory = request.RipgrepDirectory {
            if !string.Equals(request.UseBuiltinRipgrep, "false", StringComparison.OrdinalIgnoreCase) {
                if !MatchesAny("PATH", request.SecretNames) { AppendPath(variables, directory, windows) }
            }
        }
        let _ = variables.RemoveAll(entry -> MatchesAny(entry.Key, request.SecretNames))
        return ShellEnvironmentResult(variables.ToImmutableArray(), warnings.ToImmutable(), secrets.ToImmutable())
    }

    // Equal after ASCII upper-casing or, when either name is not ASCII, after Unicode simple upper-casing.
    internal func NamesMatch(name string, blocked string) bool {
        if string.Equals(AsciiUpper(name), AsciiUpper(blocked), StringComparison.Ordinal) { return true }
        if IsAscii(name) && IsAscii(blocked) { return false }
        return string.Equals(UnicodeUpper(name), UnicodeUpper(blocked), StringComparison.Ordinal)
    }

    private func MatchesAny(name string, blocked IEnumerable[string]) bool {
        for candidate in blocked {
            if NamesMatch(name, candidate) { return true }
        }
        return false
    }

    internal func IsSensitive(name string, extra ImmutableArray[string]) bool ->
        IsGitHubToken(name) || MatchesAny(name, canonicalSecrets) || MatchesAny(name, registeredProviderSettings) ||
            MatchesAny(name, extra)

    internal func IsBlocked(name string, extra ImmutableArray[string]) bool ->
        MatchesAny(name, extra) || MatchesAny(name, canonicalSecrets) ||
            MatchesAny(name, blockedNames) || HasBlockedPrefix(name)

    private func IsGitHubToken(name string) bool -> MatchesAny(name, githubTokens)

    private func HasBlockedPrefix(name string) bool {
        let ascii = AsciiUpper(name)
        let unicode = if IsAscii(name) { ascii } else { UnicodeUpper(name) }
        for prefix in blockedPrefixes {
            if ascii.StartsWith(prefix, StringComparison.Ordinal) || unicode.StartsWith(prefix, StringComparison.Ordinal) {
                return true
            }
        }
        return false
    }

    private func Register(secrets ImmutableArray[string].Builder, value string) {
        if value.Trim().Length > 0 && !secrets.Contains(value) { secrets.Add(value) }
        let normalized = RedactionFilter.NormalizeShellLineEndings(value)
        if normalized.Trim().Length > 0 && !secrets.Contains(normalized) { secrets.Add(normalized) }
    }

    private func UsableTemp(value string, windows bool) bool {
        if string.IsNullOrWhiteSpace(value) { return false }
        if !windows { return value.StartsWith('/') }
        if value.Length < 3 { return false }
        if char.IsAsciiLetter(value[0]) && value[1] == ':' && IsWindowsSeparator(value[2]) { return true }
        if !IsWindowsSeparator(value[0]) || !IsWindowsSeparator(value[1]) || IsWindowsSeparator(value[2]) { return false }
        let separator = value.IndexOfAny([]char{'\\', '/'}, 2)
        return separator >= 3 && separator + 1 < value.Length && !IsWindowsSeparator(value[separator + 1])
    }

    private func IsWindowsSeparator(ch char) bool -> ch == '\\' || ch == '/'

    private func AppendPath(variables List[KeyValuePair[string, string]], directory string, windows bool) {
        let index = Find(variables, "PATH", windows)
        if index < 0 {
            variables.Add(KeyValuePair[string, string]("PATH", directory))
            return
        }
        let current = variables[index].Value
        let comparison = if windows { StringComparison.OrdinalIgnoreCase } else { StringComparison.Ordinal }
        let separator = if windows { ';' } else { ':' }
        for part in current.Split(separator) {
            let path = ShellResolver.PathEntry(part, windows)
            let trimmed = if windows { path.TrimEnd('\\', '/') } else { path.TrimEnd('/') }
            if string.Equals(trimmed, directory, comparison) { return }
        }
        let joined = if current == "" { directory } else if current.EndsWith(separator) { current + directory }
            else { current + separator.ToString() + directory }
        variables[index] = KeyValuePair[string, string](variables[index].Key, joined)
    }

    private func Find(variables List[KeyValuePair[string, string]], name string, windows bool) int32 {
        for i in 0 ... variables.Count {
            if string.Equals(variables[i].Key, name, if windows { StringComparison.OrdinalIgnoreCase } else { StringComparison.Ordinal }) {
                return i
            }
        }
        return -1
    }

    private func Set(variables List[KeyValuePair[string, string]], name string, value string, windows bool) {
        let index = Find(variables, name, windows)
        if index >= 0 { variables[index] = KeyValuePair[string, string](name, value) }
        else { variables.Add(KeyValuePair[string, string](name, value)) }
    }

    private func ValidName(name string?, windows bool) bool {
        if name == nil || name.Length == 0 || name.Contains('=') { return false }
        return ValidText(name, windows)
    }

    // .NET replaces malformed native UTF-8 with U+FFFD before exposing a Unix entry.
    private func ValidText(text string?, windows bool) bool {
        if text == nil || text.Contains('\0') || (!windows && text.Contains('\uFFFD')) { return false }
        try {
            let _ = strictUnicode.GetByteCount(text)
            return true
        } catch (EncoderFallbackException) { return false }
    }

    private func IsAscii(text string) bool {
        for ch in text {
            if ch > '\u007F' { return false }
        }
        return true
    }

    private func AsciiUpper(text string) string -> EnvironmentSnapshot.CanonicalKey(text, true)

    // Invariant .NET casing deliberately leaves dotless i unchanged; its Unicode simple upper-case is I.
    private func UnicodeUpper(text string) string -> text.Replace('\u0131', 'I').ToUpperInvariant()
}
