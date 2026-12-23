package Galaxy.Tools.OsCoverage

import System
import System.Collections.Generic
import System.IO
import System.Linq
import System.Text
import System.Xml.Linq

public data class CoveredOsTest(
    TestKey string,
    SkipTags []string,
    ExecutedInFiles []string,
    SkippedInFiles []string
)

public data class UncoveredOsTest(
    TestKey string,
    SkipTags []string,
    SkippedInFiles []string
)

public data class OsCoverageReport(
    TrxFileCount int32,
    TotalResultCount int32,
    CoveredTests []CoveredOsTest,
    UncoveredTests []UncoveredOsTest,
    DeferredTests []UncoveredOsTest,
    Errors []string
) {
    public prop IsSuccess bool -> Errors.Length == 0 && UncoveredTests.Length == 0 && TrxFileCount > 0
}

internal class OsTestTracking {
    public let SkipTags HashSet[string] = HashSet[string](StringComparer.OrdinalIgnoreCase)
    public let SkippedInFiles HashSet[string] = HashSet[string](StringComparer.Ordinal)
}

internal data class ParsedTrxResult(
    FileLabel string,
    TestId string,
    MethodName string,
    AssemblyName string?,
    Outcome string,
    OsGatedTags []string
)

internal data class UnitTestDefinition(
    MethodName string,
    AssemblyName string?
)

public shared class OsCoverageChecker {
    private const OsGatedPrefix string = "[os-gated:"

    public func AnalyzePaths(inputPaths []string) OsCoverageReport {
        return AnalyzePaths(inputPaths, Array.Empty[string]())
    }

    public func AnalyzePaths(inputPaths []string, absentFamilies []string) OsCoverageReport {
        if inputPaths.Length == 0 {
            return OsCoverageReport(
                0,
                0,
                Array.Empty[CoveredOsTest](),
                Array.Empty[UncoveredOsTest](),
                Array.Empty[UncoveredOsTest](),
                []string{"No input paths were specified."}
            )
        }

        let errors = List[string]()
        let discovered = HashSet[string](StringComparer.Ordinal)

        for rawPath in inputPaths {
            if string.IsNullOrWhiteSpace(rawPath) {
                continue
            }
            let trimmed = rawPath.Trim()
            if trimmed.Contains('*') || trimmed.Contains('?') {
                ExpandGlob(trimmed, discovered, errors)
            } else if File.Exists(trimmed) {
                let _ = discovered.Add(Path.GetFullPath(trimmed))
            } else if Directory.Exists(trimmed) {
                for file in Directory.EnumerateFiles(trimmed, "*.trx", SearchOption.AllDirectories) {
                    let _ = discovered.Add(Path.GetFullPath(file))
                }
            } else {
                errors.Add("Input path does not exist: '$trimmed'.")
            }
        }

        if errors.Count > 0 {
            return OsCoverageReport(
                discovered.Count,
                0,
                Array.Empty[CoveredOsTest](),
                Array.Empty[UncoveredOsTest](),
                Array.Empty[UncoveredOsTest](),
                errors.ToArray()
            )
        }

        let sortedFiles = discovered.OrderBy(p -> p, StringComparer.Ordinal).ToArray()
        return AnalyzeTrxFiles(sortedFiles, absentFamilies)
    }

    public func AnalyzeTrxFiles(trxFiles []string) OsCoverageReport {
        return AnalyzeTrxFiles(trxFiles, Array.Empty[string]())
    }

    private func AnalyzeTrxFiles(trxFiles []string, absentFamilies []string) OsCoverageReport {
        if trxFiles.Length == 0 {
            return OsCoverageReport(
                0,
                0,
                Array.Empty[CoveredOsTest](),
                Array.Empty[UncoveredOsTest](),
                Array.Empty[UncoveredOsTest](),
                []string{"No .trx files were found."}
            )
        }

        let uniqueFiles = trxFiles
            .Where(f -> !string.IsNullOrWhiteSpace(f))
            .Select(f -> Path.GetFullPath(f.Trim()))
            .Distinct(StringComparer.Ordinal)
            .OrderBy(f -> f, StringComparer.Ordinal)
            .ToArray()

        let errors = List[string]()
        let parsedResults = List[ParsedTrxResult]()
        let qualifiedByTestId = Dictionary[string, HashSet[string]](StringComparer.OrdinalIgnoreCase)
        let qualifiedByMethod = Dictionary[string, HashSet[string]](StringComparer.Ordinal)
        var totalResults int32 = 0

        // Pass 1: Parse all TRX files and index qualified (assembly-scoped) identities.
        for file in uniqueFiles {
            if !File.Exists(file) {
                errors.Add("TRX file does not exist: '$file'.")
                continue
            }

            let fileLabel = Path.GetFileName(file)
            try {
                let doc = XDocument.Load(file)
                let root = doc.Root
                if root == nil {
                    errors.Add("TRX file '$file' has no XML root element.")
                    continue
                }

                let definitions = BuildTestDefinitionMap(root)
                let resultElements = root.Descendants()
                    .Where(e -> string.Equals(e.Name.LocalName, "UnitTestResult", StringComparison.Ordinal))
                    .ToArray()

                if resultElements.Length == 0 {
                    errors.Add("TRX file '$file' contains zero UnitTestResult elements.")
                    continue
                }

                totalResults += resultElements.Length

                for elem in resultElements {
                    let testName = elem.Attribute("testName")?.Value?.Trim() ?? ""
                    let testId = elem.Attribute("testId")?.Value?.Trim() ?? ""
                    let outcome = elem.Attribute("outcome")?.Value?.Trim() ?? ""

                    let (methodName, assemblyName) = ResolveMethodAndAssembly(testId, testName, definitions)
                    if string.IsNullOrWhiteSpace(methodName) {
                        continue
                    }

                    var tags = Array.Empty[string]()
                    if string.Equals(outcome, "NotExecuted", StringComparison.OrdinalIgnoreCase) {
                        let markerTexts = ExtractOutputTexts(elem)
                        tags = ExtractOsGatedTags(markerTexts)
                    }

                    parsedResults.Add(ParsedTrxResult(fileLabel, testId, methodName, assemblyName, outcome, tags))

                    if let asm = assemblyName {
                        let qualifiedKey = "${asm}::${methodName}"
                        if !qualifiedByMethod.ContainsKey(methodName) {
                            qualifiedByMethod[methodName] = HashSet[string](StringComparer.Ordinal)
                        }
                        let _ = qualifiedByMethod[methodName].Add(qualifiedKey)

                        if testId.Length > 0 {
                            if !qualifiedByTestId.ContainsKey(testId) {
                                qualifiedByTestId[testId] = HashSet[string](StringComparer.Ordinal)
                            }
                            let _ = qualifiedByTestId[testId].Add(qualifiedKey)
                        }
                    }
                }
            } catch (ex Exception) {
                errors.Add("Failed to parse TRX file '$file': ${ex.Message}")
            }
        }

        // Pass 2: Reconcile qualified and unqualified entries, reporting ambiguity instead of miscrediting.
        let osGated = Dictionary[string, OsTestTracking](StringComparer.Ordinal)
        let executed = Dictionary[string, HashSet[string]](StringComparer.Ordinal)
        let recordedAmbiguityErrors = HashSet[string](StringComparer.Ordinal)

        for item in parsedResults {
            let resolvedKey = ReconcileKey(
                item,
                qualifiedByTestId,
                qualifiedByMethod,
                errors,
                recordedAmbiguityErrors
            )
            if resolvedKey == nil {
                continue
            }

            if string.Equals(item.Outcome, "NotExecuted", StringComparison.OrdinalIgnoreCase) {
                if item.OsGatedTags.Length > 0 {
                    if !osGated.ContainsKey(resolvedKey) {
                        osGated[resolvedKey] = OsTestTracking()
                    }
                    let tracking = osGated[resolvedKey]
                    let _ = tracking.SkippedInFiles.Add(item.FileLabel)
                    for tag in item.OsGatedTags {
                        let _ = tracking.SkipTags.Add(tag)
                    }
                }
            } else if string.Equals(item.Outcome, "Passed", StringComparison.OrdinalIgnoreCase) ||
                      string.Equals(item.Outcome, "Failed", StringComparison.OrdinalIgnoreCase) {
                if !executed.ContainsKey(resolvedKey) {
                    executed[resolvedKey] = HashSet[string](StringComparer.Ordinal)
                }
                let _ = executed[resolvedKey].Add(item.FileLabel)
            }
        }

        let covered = List[CoveredOsTest]()
        let uncovered = List[UncoveredOsTest]()
        let deferred = List[UncoveredOsTest]()
        let absent = HashSet[string](absentFamilies, StringComparer.OrdinalIgnoreCase)

        for key in osGated.Keys.OrderBy(k -> k, StringComparer.Ordinal) {
            let tracking = osGated[key]
            let sortedTags = tracking.SkipTags.OrderBy(t -> t, StringComparer.OrdinalIgnoreCase).ToArray()
            let sortedSkipped = tracking.SkippedInFiles.OrderBy(f -> f, StringComparer.Ordinal).ToArray()

            if executed.TryGetValue(key, out let execFiles) && execFiles.Count > 0 {
                let sortedExecuted = execFiles.OrderBy(f -> f, StringComparer.Ordinal).ToArray()
                covered.Add(CoveredOsTest(key, sortedTags, sortedExecuted, sortedSkipped))
            } else if sortedTags.All(tag -> OnlyAbsentFamilies(tag, absent)) {
                deferred.Add(UncoveredOsTest(key, sortedTags, sortedSkipped))
            } else {
                uncovered.Add(UncoveredOsTest(key, sortedTags, sortedSkipped))
            }
        }

        return OsCoverageReport(
            uniqueFiles.Length,
            totalResults,
            covered.ToArray(),
            uncovered.ToArray(),
            deferred.ToArray(),
            errors.ToArray()
        )
    }

    private func OnlyAbsentFamilies(tag string, absent HashSet[string]) bool {
        if !tag.EndsWith("]", StringComparison.Ordinal) {
            return false
        }
        let platforms = tag.Substring(OsGatedPrefix.Length, tag.Length - OsGatedPrefix.Length - 1)
        for value in platforms.Split(',') {
            let platform = value.Trim().ToLowerInvariant()
            if platform == "unix" {
                if !absent.Contains("linux") || !absent.Contains("macos") {
                    return false
                }
            } else if platform == "linux" || platform == "macos" || platform == "windows" {
                if !absent.Contains(platform) {
                    return false
                }
            } else {
                return false
            }
        }
        return true
    }

    public func FormatReport(report OsCoverageReport) string {
        let sb = StringBuilder()
        let _ = sb.AppendLine(
            "os-coverage: scanned ${report.TrxFileCount} TRX file(s), " +
            "${report.TotalResultCount} result(s), " +
            "${report.CoveredTests.Length} covered OS-gated test(s), " +
            "${report.UncoveredTests.Length} uncovered, ${report.DeferredTests.Length} deferred OS-gated test(s)."
        )

        if report.CoveredTests.Length > 0 {
            let _ = sb.AppendLine("Covered OS-gated tests:")
            for item in report.CoveredTests {
                let tags = string.Join(", ", item.SkipTags)
                let execList = string.Join(", ", item.ExecutedInFiles)
                let skipList = string.Join(", ", item.SkippedInFiles)
                let _ = sb.AppendLine("  [OK] ${item.TestKey} ($tags) — executed in [$execList], skipped in [$skipList]")
            }
        }

        if report.UncoveredTests.Length > 0 {
            let _ = sb.AppendLine("Uncovered OS-gated tests (executed on ZERO legs):")
            for item in report.UncoveredTests {
                let tags = string.Join(", ", item.SkipTags)
                let skipList = string.Join(", ", item.SkippedInFiles)
                let _ = sb.AppendLine("  [FAIL] ${item.TestKey} ($tags) — skipped in [$skipList], executed in []")
            }
        }

        if report.DeferredTests.Length > 0 {
            let _ = sb.AppendLine("Deferred OS-gated tests (no eligible OS family selected):")
            for item in report.DeferredTests {
                let tags = string.Join(", ", item.SkipTags)
                let _ = sb.AppendLine("  [DEFERRED] ${item.TestKey} ($tags)")
            }
        }

        if report.Errors.Length > 0 {
            let _ = sb.AppendLine("Errors:")
            for err in report.Errors {
                let _ = sb.AppendLine("  [ERROR] $err")
            }
        }

        return sb.ToString().TrimEnd()
    }

    private func ExpandGlob(pattern string, discovered HashSet[string], errors List[string]) {
        let normalized = pattern.Replace('\\', '/')
        let hasDoubleStar = normalized.Contains("**", StringComparison.Ordinal)
        var baseDir = "."
        var filePattern = normalized

        if hasDoubleStar {
            let idx = normalized.IndexOf("**", StringComparison.Ordinal)
            let prefix = normalized.Substring(0, idx).TrimEnd('/')
            if prefix.Length > 0 {
                baseDir = prefix
            }
            let suffix = normalized.Substring(idx + 2).TrimStart('/')
            filePattern = if suffix.Length > 0 { suffix } else { "*.trx" }
        } else {
            let lastSlash = normalized.LastIndexOf('/')
            if lastSlash >= 0 {
                baseDir = normalized.Substring(0, lastSlash)
                if baseDir.Length == 0 {
                    baseDir = "/"
                }
                filePattern = normalized.Substring(lastSlash + 1)
            }
        }

        if !Directory.Exists(baseDir) {
            errors.Add("Glob base directory does not exist: '$baseDir' (from '$pattern').")
            return
        }

        let option = if hasDoubleStar { SearchOption.AllDirectories } else { SearchOption.TopDirectoryOnly }
        for match in Directory.EnumerateFiles(baseDir, filePattern, option) {
            let _ = discovered.Add(Path.GetFullPath(match))
        }
    }

    private func ReconcileKey(
        item ParsedTrxResult,
        qualifiedByTestId Dictionary[string, HashSet[string]],
        qualifiedByMethod Dictionary[string, HashSet[string]],
        errors List[string],
        recordedAmbiguityErrors HashSet[string]
    ) string? {
        if let asm = item.AssemblyName {
            return "${asm}::${item.MethodName}"
        }

        if item.TestId.Length > 0 && qualifiedByTestId.TryGetValue(item.TestId, out let idCandidates) {
            let matchingMethod = idCandidates
                .Where(k -> k.EndsWith("::${item.MethodName}", StringComparison.Ordinal))
                .OrderBy(k -> k, StringComparer.Ordinal)
                .ToArray()
            if matchingMethod.Length == 1 {
                return matchingMethod[0]
            }
            if matchingMethod.Length > 1 {
                let err =
                    "Ambiguous unqualified test result in '${item.FileLabel}' for testId '${item.TestId}' " +
                    "('${item.MethodName}'): matches multiple assemblies [${string.Join(", ", matchingMethod)}]."
                if recordedAmbiguityErrors.Add(err) {
                    errors.Add(err)
                }
                return nil
            }
        }

        if qualifiedByMethod.TryGetValue(item.MethodName, out let methodCandidates) {
            let sorted = methodCandidates.OrderBy(k -> k, StringComparer.Ordinal).ToArray()
            if sorted.Length == 1 {
                return sorted[0]
            }
            if sorted.Length > 1 {
                let err =
                    "Ambiguous unqualified test result in '${item.FileLabel}' for '${item.MethodName}': " +
                    "matches multiple assemblies [${string.Join(", ", sorted)}]."
                if recordedAmbiguityErrors.Add(err) {
                    errors.Add(err)
                }
                return nil
            }
        }

        return item.MethodName
    }

    private func BuildTestDefinitionMap(root XElement) Dictionary[string, UnitTestDefinition] {
        let defMap = Dictionary[string, UnitTestDefinition](StringComparer.OrdinalIgnoreCase)
        for unitTest in root.Descendants().Where(e -> string.Equals(e.Name.LocalName, "UnitTest", StringComparison.Ordinal)) {
            let id = unitTest.Attribute("id")?.Value?.Trim()
            if string.IsNullOrWhiteSpace(id) {
                continue
            }
            let testMethod = unitTest.Elements()
                .FirstOrDefault(e -> string.Equals(e.Name.LocalName, "TestMethod", StringComparison.Ordinal))
            let storage = unitTest.Attribute("storage")?.Value?.Trim()
            let codeBase = testMethod?.Attribute("codeBase")?.Value?.Trim()
            let assemblyName = ExtractAssemblyName(codeBase) ?? ExtractAssemblyName(storage)

            let className = testMethod?.Attribute("className")?.Value?.Trim()
            let methodName = testMethod?.Attribute("name")?.Value?.Trim()
            var canonicalMethod = ""
            if !string.IsNullOrWhiteSpace(className) && !string.IsNullOrWhiteSpace(methodName) {
                canonicalMethod = "$className.$methodName"
            } else {
                let rawName = unitTest.Attribute("name")?.Value?.Trim() ?? ""
                canonicalMethod = StripTheoryArguments(rawName)
            }
            if !string.IsNullOrWhiteSpace(canonicalMethod) {
                defMap[id] = UnitTestDefinition(canonicalMethod, assemblyName)
            }
        }
        return defMap
    }

    private func ExtractAssemblyName(pathOrName string?) string? {
        if pathOrName == nil || string.IsNullOrWhiteSpace(pathOrName) {
            return nil
        }
        let normalized = pathOrName.Trim().Replace('\\', '/')
        let lastSlash = normalized.LastIndexOf('/')
        let fileName = if lastSlash >= 0 { normalized.Substring(lastSlash + 1) } else { normalized }
        if string.IsNullOrWhiteSpace(fileName) {
            return nil
        }
        let withoutExt = Path.GetFileNameWithoutExtension(fileName)
        if string.IsNullOrWhiteSpace(withoutExt) {
            return nil
        }
        return withoutExt.ToLowerInvariant()
    }

    private func ResolveMethodAndAssembly(
        testId string,
        testName string,
        definitions Dictionary[string, UnitTestDefinition]
    ) (string, string?) {
        if testId.Length > 0 && definitions.TryGetValue(testId, out let def) {
            return (def.MethodName, def.AssemblyName)
        }
        return (StripTheoryArguments(testName), nil)
    }

    private func StripTheoryArguments(testName string) string {
        if testName.Length == 0 {
            return ""
        }
        let parenIdx = testName.IndexOf('(')
        if parenIdx > 0 {
            return testName.Substring(0, parenIdx).Trim()
        }
        return testName
    }

    private func ExtractOutputTexts(unitTestResult XElement) []string {
        let texts = List[string]()
        let output = unitTestResult.Elements()
            .FirstOrDefault(e -> string.Equals(e.Name.LocalName, "Output", StringComparison.Ordinal))
        if output == nil {
            return Array.Empty[string]()
        }

        for desc in output.Descendants() {
            let local = desc.Name.LocalName
            if string.Equals(local, "StdOut", StringComparison.Ordinal) ||
               string.Equals(local, "Message", StringComparison.Ordinal) {
                let value = desc.Value
                if !string.IsNullOrWhiteSpace(value) {
                    texts.Add(value)
                }
            }
        }
        return texts.ToArray()
    }

    private func ExtractOsGatedTags(texts []string) []string {
        let tags = List[string]()
        for text in texts {
            var searchStart = 0
            while searchStart < text.Length {
                let start = text.IndexOf(OsGatedPrefix, searchStart, StringComparison.OrdinalIgnoreCase)
                if start < 0 {
                    break
                }
                let end = text.IndexOf(']', start)
                if end > start {
                    tags.Add(text.Substring(start, end - start + 1))
                    searchStart = end + 1
                } else {
                    tags.Add(OsGatedPrefix)
                    break
                }
            }
        }
        return tags.ToArray()
    }
}
