package Galaxy.Tools.SchemaGen

import System
import System.Collections.Generic
import System.Diagnostics
import System.IO
import System.Linq
import System.Text
import System.Text.Json

public data class CompatFinding(
    Kind string,
    File string,
    Path string,
    Stability string,
    Waivable bool,
    Waived bool,
    Message string
)

public data class CompatReport(
    Findings []CompatFinding,
    Errors []string
) {
    public prop BlockingFindings []CompatFinding ->
        Findings.Where(f -> !f.Waived).ToArray()

    public prop WaivedFindings []CompatFinding ->
        Findings.Where(f -> f.Waived).ToArray()

    public prop HasBlocking bool ->
        Errors.Length > 0 || Findings.Any(f -> !f.Waived)
}

internal data class CompatRemoteVersion(Number int32, Schema JsonElement, Keyword string)

internal class CompatSchemaSet {
    internal var Exists bool = true
    internal var ProtocolVersion int32 = 1
    internal var Api JsonElement? = nil
    internal var SessionEvents JsonElement? = nil
    internal var LifecycleDiagnostics JsonElement? = nil
    internal var Remote JsonElement? = nil
    internal var RemoteProtocolVersion CompatRemoteVersion? = nil
}

public shared class SchemaCompat {
    public const BreakOkLabel string = "schema-break-ok"

    public func ParseLabels(raw string?) []string {
        if string.IsNullOrWhiteSpace(raw) {
            return Array.Empty[string]()
        }
        let result = List[string]()
        let seen = HashSet[string](StringComparer.OrdinalIgnoreCase)
        for token in raw.Split([]char{',', '\n', '\r'}, StringSplitOptions.RemoveEmptyEntries) {
            let trimmed = token.Trim()
            if trimmed.Length > 0 && seen.Add(trimmed) {
                result.Add(trimmed)
            }
        }
        return result.ToArray()
    }

    public func FormatFinding(finding CompatFinding) string {
        let status = if finding.Waived { "[WAIVED: $BreakOkLabel]" } else { "[BLOCKING]" }
        let waivable = if finding.Waivable { "true" } else { "false" }
        return "$status ${finding.Kind} (stability=${finding.Stability}, waivable=$waivable) ${finding.File}#${finding.Path}: ${finding.Message}"
    }

    public func CheckDirectories(baseDir string, candidateDir string, labels []string) CompatReport {
        return CheckDirectories(baseDir, candidateDir, labels, TimeProvider.System)
    }

    public func CheckDirectories(baseDir string, candidateDir string, labels []string, timeProvider TimeProvider) CompatReport {
        let errors = List[string]()
        let baseSet = LoadDirectory(baseDir, "base", errors)
        let candSet = LoadDirectory(candidateDir, "candidate", errors)
        if errors.Count > 0 {
            return CompatReport(Array.Empty[CompatFinding](), errors.ToArray())
        }
        return CompareSets(baseSet, candSet, labels, timeProvider.GetUtcNow())
    }

    public func CheckGitBase(baseRef string, candidateDir string, labels []string) CompatReport {
        return CheckGitBase(baseRef, candidateDir, labels, TimeProvider.System)
    }

    public func CheckGitBase(baseRef string, candidateDir string, labels []string, timeProvider TimeProvider) CompatReport {
        let errors = List[string]()
        let candSet = LoadDirectory(candidateDir, "candidate", errors)
        let baseSet = LoadGitRef(baseRef, candidateDir, errors)
        if errors.Count > 0 {
            return CompatReport(Array.Empty[CompatFinding](), errors.ToArray())
        }
        return CompareSets(baseSet, candSet, labels, timeProvider.GetUtcNow())
    }

    private func CompareSets(baseSet CompatSchemaSet, candSet CompatSchemaSet, labels []string, asOf DateTimeOffset) CompatReport {
        if !baseSet.Exists {
            return CompatReport(Array.Empty[CompatFinding](), Array.Empty[string]())
        }
        if baseSet.ProtocolVersion == candSet.ProtocolVersion &&
           SameDocument(baseSet.Api, candSet.Api) && SameDocument(baseSet.SessionEvents, candSet.SessionEvents) &&
           SameDocument(baseSet.LifecycleDiagnostics, candSet.LifecycleDiagnostics) && SameDocument(baseSet.Remote, candSet.Remote) {
            return CompatReport(Array.Empty[CompatFinding](), Array.Empty[string]())
        }
        let errors = List[string]()
        if candSet.ProtocolVersion < baseSet.ProtocolVersion {
            errors.Add("COMPAT protocol-version.json: protocol version decreased from ${baseSet.ProtocolVersion} to ${candSet.ProtocolVersion}.")
        }
        var remoteIncrease (CompatRemoteVersion, CompatRemoteVersion)? = nil
        if let baseRemoteVer = baseSet.RemoteProtocolVersion, let candRemoteVer = candSet.RemoteProtocolVersion {
            if candRemoteVer.Number < baseRemoteVer.Number {
                errors.Add("COMPAT remote.schema.json: remote protocol version decreased from ${baseRemoteVer.Number} to ${candRemoteVer.Number}.")
            } else if candRemoteVer.Number > baseRemoteVer.Number {
                remoteIncrease = (baseRemoteVer, candRemoteVer)
            }
        }
        if errors.Count > 0 {
            return CompatReport(Array.Empty[CompatFinding](), errors.ToArray())
        }

        let hasBreakOk = labels.Any(l -> string.Equals(l.Trim(), BreakOkLabel, StringComparison.OrdinalIgnoreCase))
        let apiVersionBumped = candSet.ProtocolVersion > baseSet.ProtocolVersion
        let differ = SchemaDiffEngine(hasBreakOk, asOf, baseSet, candSet)
        if let baseApi = baseSet.Api, let candApi = candSet.Api {
            differ.DiffApiDocument("api.schema.json", baseApi, candApi, false, apiVersionBumped)
        }
        if let baseEvents = baseSet.SessionEvents, let candEvents = candSet.SessionEvents {
            differ.DiffSessionEvents("session-events.schema.json", baseEvents, candEvents)
        }
        if let baseDiag = baseSet.LifecycleDiagnostics, let candDiag = candSet.LifecycleDiagnostics {
            differ.DiffDefinitionsDocument("lifecycle-diagnostics.schema.json", baseDiag, candDiag, apiVersionBumped)
        }
        if let baseRemote = baseSet.Remote {
            if let candRemote = candSet.Remote {
                differ.DiffApiDocument("remote.schema.json", baseRemote, candRemote, true, remoteIncrease != nil, remoteIncrease)
            } else {
                differ.DiffRemovedRemoteDocument("remote.schema.json", baseRemote)
            }
        } else if let candRemote = candSet.Remote {
            differ.ValidateRemote("remote.schema.json", candRemote)
        }
        return CompatReport(differ.Finish(), differ.Errors.Distinct(StringComparer.Ordinal).Order(StringComparer.Ordinal).ToArray())
    }

    private func SameDocument(left JsonElement?, right JsonElement?) bool ->
        SchemaDiffEngine.Same(left ?? default(JsonElement), right ?? default(JsonElement))

    private func LoadDirectory(dir string, side string, errors List[string]) CompatSchemaSet {
        let set = CompatSchemaSet()
        if !Directory.Exists(dir) {
            errors.Add("COMPAT: $side schema directory '$dir' does not exist.")
            return set
        }
        let versionPath = Path.Combine(dir, "protocol-version.json")
        if File.Exists(versionPath) {
            ReadVersion(set, File.ReadAllBytes(versionPath), "$side/protocol-version.json", errors)
        } else {
            errors.Add("COMPAT: missing $side protocol-version.json.")
        }
        set.Api = LoadRequiredFile(dir, "api.schema.json", side, errors)
        set.SessionEvents = LoadRequiredFile(dir, "session-events.schema.json", side, errors)
        set.LifecycleDiagnostics = LoadRequiredFile(dir, "lifecycle-diagnostics.schema.json", side, errors)
        let remotePath = Path.Combine(dir, "remote.schema.json")
        if File.Exists(remotePath) {
            set.Remote = ParseBytes(File.ReadAllBytes(remotePath), "$side/remote.schema.json", errors)
            if let remoteDoc = set.Remote {
                set.RemoteProtocolVersion = ExtractRemoteProtocolVersion(remoteDoc)
            }
        }
        return set
    }

    private func LoadRequiredFile(dir string, file string, side string, errors List[string]) JsonElement? {
        let fullPath = Path.Combine(dir, file)
        if !File.Exists(fullPath) {
            errors.Add("COMPAT: missing required $side schema file '$fullPath'.")
            return nil
        }
        return ParseBytes(File.ReadAllBytes(fullPath), "$side/$file", errors)
    }

    private func LoadGitRef(baseRef string, candidateDir string, errors List[string]) CompatSchemaSet {
        let set = CompatSchemaSet()
        let fullCandidate = Path.GetFullPath(candidateDir)
        let workDir = if Directory.Exists(fullCandidate) { fullCandidate } else { Directory.GetCurrentDirectory() }

        let (topExit, topOut, topErr) = RunGit(workDir, []string{"rev-parse", "--show-toplevel"})
        if topExit != 0 {
            errors.Add("COMPAT: failed to locate git repository for base '$baseRef': ${topErr.Trim()}")
            return set
        }
        let repoRoot = Encoding.UTF8.GetString(topOut).Trim()
        let (revExit, revOut, revErr) = RunGit(repoRoot, []string{"rev-parse", "--verify", "--quiet", "--end-of-options", "$baseRef^{commit}"})
        if revExit != 0 {
            errors.Add("COMPAT: base ref '$baseRef' is not a valid Git commit: ${revErr.Trim()}")
            return set
        }
        let commit = Encoding.UTF8.GetString(revOut).Trim()

        let relPath = Path.GetRelativePath(repoRoot, fullCandidate).Replace('\\', '/').TrimEnd('/')
        if relPath.StartsWith("..", StringComparison.Ordinal) {
            errors.Add("COMPAT: candidate schema directory '$candidateDir' is outside git repository '$repoRoot'.")
            return set
        }
        let treePath = if relPath == "." || relPath == "" { "" } else { relPath }

        if treePath != "" {
            let (lsExit, lsOut, lsErr) = RunGit(repoRoot, []string{"ls-tree", "-d", commit, "--", treePath})
            if lsExit != 0 {
                errors.Add("COMPAT: git ls-tree failed for '$commit:$treePath': ${lsErr.Trim()}")
                return set
            }
            if Encoding.UTF8.GetString(lsOut).Trim().Length == 0 {
                set.Exists = false
                return set
            }
        }

        let prefix = if treePath == "" { "" } else { "$treePath/" }
        if TryGitShow(repoRoot, commit, "${prefix}protocol-version.json", out let versionBytes) {
            ReadVersion(set, versionBytes, "$baseRef:protocol-version.json", errors)
        } else {
            errors.Add("COMPAT: missing base protocol-version.json at '$baseRef'.")
        }

        set.Api = LoadRequiredGitFile(repoRoot, commit, baseRef, "${prefix}api.schema.json", errors)
        set.SessionEvents = LoadRequiredGitFile(repoRoot, commit, baseRef, "${prefix}session-events.schema.json", errors)
        set.LifecycleDiagnostics = LoadRequiredGitFile(repoRoot, commit, baseRef, "${prefix}lifecycle-diagnostics.schema.json", errors)
        if TryGitShow(repoRoot, commit, "${prefix}remote.schema.json", out let remoteBytes) {
            set.Remote = ParseBytes(remoteBytes, "$baseRef:remote.schema.json", errors)
            if let remoteDoc = set.Remote {
                set.RemoteProtocolVersion = ExtractRemoteProtocolVersion(remoteDoc)
            }
        }
        return set
    }

    private func ReadVersion(set CompatSchemaSet, bytes []uint8, label string, errors List[string]) {
        if let doc = ParseBytes(bytes, label, errors) {
            let version = Field(doc, "version")
            if doc.ValueKind != JsonValueKind.Object || doc.GetPropertyCount() != 1 ||
               version.ValueKind != JsonValueKind.Number || !version.TryGetInt32(out let n) || n < 1 {
                errors.Add("COMPAT $label: expected the sole field 'version' to be a positive integer.")
            } else {
                set.ProtocolVersion = n
            }
        }
    }

    private func ExtractRemoteProtocolVersion(remoteDoc JsonElement) CompatRemoteVersion? {
        if remoteDoc.ValueKind != JsonValueKind.Object {
            return nil
        }
        for key in []string{"x-protocol-version", "protocolVersion"} {
            if remoteDoc.TryGetProperty(key, out let val) && val.ValueKind == JsonValueKind.Number && val.TryGetInt32(out let n) {
                return CompatRemoteVersion(n, remoteDoc, key)
            }
        }
        // Check remote.hello's result.properties.protocolVersion.const (or single-value enum).
        if remoteDoc.TryGetProperty("server", out let server) && server.ValueKind == JsonValueKind.Object {
            var hello = default(JsonElement)
            if server.TryGetProperty("remote.hello", out hello) {
                // direct dotted key
            } else if server.TryGetProperty("remote", out let rem) && rem.ValueKind == JsonValueKind.Object {
                let _ = rem.TryGetProperty("hello", out hello)
            }
            if hello.ValueKind == JsonValueKind.Object && hello.TryGetProperty("result", out let res) {
                let index = CompatSchemaIndex(remoteDoc)
                index.RegisterApiGroups(true)
                let shape = ResolveVersionAlias(index, res)
                let version = ResolveVersionAlias(index, Field(Field(shape, "properties"), "protocolVersion"))
                let literal = Field(version, "const")
                if literal.ValueKind == JsonValueKind.Number && literal.TryGetInt32(out let n) {
                    return CompatRemoteVersion(n, version, "const")
                }
                let values = Field(version, "enum")
                if values.ValueKind == JsonValueKind.Array && values.GetArrayLength() == 1 &&
                   values[0].ValueKind == JsonValueKind.Number && values[0].TryGetInt32(out let singleton) {
                    return CompatRemoteVersion(singleton, version, "enum")
                }
            }
        }
        return nil
    }

    private func ResolveVersionAlias(index CompatSchemaIndex, node JsonElement) JsonElement {
        let seen = HashSet[JsonElement]()
        var current = node
        while current.ValueKind == JsonValueKind.Object && seen.Add(current) {
            if SchemaDiffEngine.HasReferenceSiblings(current) {
                return if SchemaDiffEngine.OpaqueShape(current) || Field(current, "$$ref").ValueKind != JsonValueKind.Undefined {
                    default(JsonElement)
                } else { current }
            }
            if let target = index.Resolve(current, "$$ref") {
                current = target
            } else {
                return current
            }
        }
        return default(JsonElement)
    }

    private func LoadRequiredGitFile(repoRoot string, commit string, baseRef string, gitPath string, errors List[string]) JsonElement? {
        if !TryGitShow(repoRoot, commit, gitPath, out let bytes) {
            errors.Add("COMPAT: missing required base schema '$baseRef:$gitPath'.")
            return nil
        }
        return ParseBytes(bytes, "$baseRef:$gitPath", errors)
    }

    private func TryGitShow(repoRoot string, commit string, gitPath string, out bytes []uint8) bool {
        bytes = Array.Empty[uint8]()
        let spec = "$commit:$gitPath"
        let (existsExit, _, _) = RunGit(repoRoot, []string{"cat-file", "-e", spec})
        if existsExit != 0 {
            return false
        }
        let (showExit, showOut, _) = RunGit(repoRoot, []string{"show", spec})
        if showExit != 0 {
            return false
        }
        bytes = showOut
        return true
    }

    private func RunGit(workDir string, args []string) (int32, []uint8, string) {
        let psi = ProcessStartInfo("git")
        psi.WorkingDirectory = workDir
        psi.RedirectStandardOutput = true
        psi.RedirectStandardError = true
        psi.UseShellExecute = false
        // Support root-owned containers (such as Alpine CI) reading host-owned checkouts.
        psi.ArgumentList.Add("-c")
        psi.ArgumentList.Add("safe.directory=*")
        for arg in args {
            psi.ArgumentList.Add(arg)
        }
        using let process = Process.Start(psi) ?? throw IOException("Failed to start git process.")
        let stderrTask = process.StandardError.ReadToEndAsync()
        using let stdout = MemoryStream()
        process.StandardOutput.BaseStream.CopyTo(stdout)
        process.WaitForExit()
        let stderr = stderrTask.GetAwaiter().GetResult()
        return (process.ExitCode, stdout.ToArray(), stderr)
    }

    private func ParseBytes(bytes []uint8, label string, errors List[string]) JsonElement? {
        try {
            let text = UTF8Encoding(false, true).GetString(bytes)
            using let doc = JsonDocument.Parse(text, JsonDocumentOptions{AllowDuplicateProperties: false})
            return doc.RootElement.Clone()
        } catch (e JsonException) {
            errors.Add("COMPAT $label: ${e.Message}")
        } catch (e DecoderFallbackException) {
            errors.Add("COMPAT $label: ${e.Message}")
        } catch (e IOException) {
            errors.Add("COMPAT $label: ${e.Message}")
        }
        return nil
    }
}
