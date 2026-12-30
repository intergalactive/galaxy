package Galaxy.Runtime.Core

import Galaxy.Base.Configuration
import System
import System.Collections
import System.Collections.Generic
import System.Collections.Immutable
import System.Globalization
import System.IO
import System.Runtime.InteropServices
import System.Text

// The baked shell-session environment: 08 §10.4 steps 1 and 3–7.
internal data class ShellEnvironmentRequest(SessionId string, Kind ShellKind, Windows bool,
                                            SecretNames ImmutableArray[string], KeepBashEnv bool,
                                            RipgrepDirectory string?, UseBuiltinRipgrep string?)

internal data class ShellEnvironmentResult(Variables ImmutableArray[KeyValuePair[string, string]],
                                           Warnings ImmutableArray[string], Secrets ImmutableArray[string])

internal shared class ShellEnvironment {
    private let strictUnicode UTF8Encoding = UTF8Encoding(false, true)

    // Canonical secret variables (09 §18.1); GitHub tokens are listed separately.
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
    private var mutationSnapshot List[KeyValuePair[string, string]]? = nil

    internal func ReadProcess() IReadOnlyList[KeyValuePair[string, string]] {
        if let cached = mutationSnapshot { return cached }
        let result = List[KeyValuePair[string, string]]()
        mutationSnapshot = result
        let entries = OperationalKnobEnvironment.ReadChildEnvironment().GetEnumerator()
        while entries.MoveNext() {
            if entries.Key is string name && entries.Value is string value {
                result.Add(KeyValuePair[string, string](name, value))
            }
        }
        return result
    }

    // <root>/ripgrep/bin/<platform>-<arch>, probed beside the runtime library (01 §11.2).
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
        return if Directory.Exists(directory) { directory } else { nil }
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
            let key = EnvironmentSnapshot.CanonicalKey(entry.Key, windows)
            if chosen.TryGetValue(key, out let existing) {
                let _ = collided.Add(key)
                if string.CompareOrdinal(entry.Key, existing.Key) >= 0 { continue }
            }
            chosen[key] = entry
        }
        for key in collided {
            warnings.Add("Several process environment names map to $key; the first in ordinal order is kept.")
        }
        // Step 3: remove blocked names. Matching ignores case, so it can only remove more.
        let variables = List[KeyValuePair[string, string]]()
        for key, entry in chosen {
            let value = entry.Value
            if IsGitHubToken(key) && !MatchesAny(key, request.SecretNames) {
                Register(secrets, value)
                variables.Add(KeyValuePair[string, string](key, value))
                continue
            }
            if MatchesAny(key, canonicalSecrets) || MatchesAny(key, registeredProviderSettings) ||
                MatchesAny(key, request.SecretNames) {
                Register(secrets, value)
                continue
            }
            if IsGitHubToken(key) || MatchesAny(key, blockedNames) || HasBlockedPrefix(key) { continue }
            variables.Add(KeyValuePair[string, string](key, value))
        }
        variables.Sort((left, right) -> string.CompareOrdinal(left.Key, right.Key))
        // Step 4.
        Set(variables, "GALAXY_AGENT", "1", windows)
        if Find(variables, "TMPDIR", windows) < 0 {
            let temp = Path.GetTempPath()
            if temp != "" { Set(variables, "TMPDIR", Path.TrimEndingDirectorySeparator(temp), windows) }
        }
        Set(variables, "GALAXY_AGENT_SESSION_ID", request.SessionId, windows)
        // Step 5: append after any GIT_CONFIG_COUNT entries the user already exported.
        let countIndex = Find(variables, "GIT_CONFIG_COUNT", windows)
        var existing = 0
        if countIndex >= 0 && !int32.TryParse(variables[countIndex].Value, NumberStyles.None,
                                              CultureInfo.InvariantCulture, out existing) || existing > 1000000 {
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
                AppendPath(variables, directory, windows)
            }
        }
        return ShellEnvironmentResult(variables.ToImmutableArray(), warnings.ToImmutable(), secrets.ToImmutable())
    }

    // Equal after ASCII upper-casing or, when either name is not ASCII, after Unicode simple upper-casing.
    internal func NamesMatch(name string, blocked string) bool {
        if string.Equals(AsciiUpper(name), AsciiUpper(blocked), StringComparison.Ordinal) { return true }
        if IsAscii(name) && IsAscii(blocked) { return false }
        return string.Equals(name.ToUpperInvariant(), blocked.ToUpperInvariant(), StringComparison.Ordinal)
    }

    private func MatchesAny(name string, blocked IEnumerable[string]) bool {
        for candidate in blocked {
            if NamesMatch(name, candidate) { return true }
        }
        return false
    }

    private func IsGitHubToken(name string) bool -> MatchesAny(name, githubTokens)

    private func HasBlockedPrefix(name string) bool {
        let ascii = AsciiUpper(name)
        let unicode = if IsAscii(name) { ascii } else { name.ToUpperInvariant() }
        for prefix in blockedPrefixes {
            if ascii.StartsWith(prefix, StringComparison.Ordinal) || unicode.StartsWith(prefix, StringComparison.Ordinal) {
                return true
            }
        }
        return false
    }

    private func Register(secrets ImmutableArray[string].Builder, value string) {
        if value.Trim().Length > 0 && !secrets.Contains(value) { secrets.Add(value) }
    }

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
            if string.Equals(ShellResolver.PathEntry(part, windows), directory, comparison) { return }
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
}
