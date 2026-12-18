package Galaxy.Tools.SchemaGen

import System
import System.Collections.Generic
import System.IO
import System.Linq
import System.Text

public shared class GoldenGate {
    public func Check(schemaDir string, goldenDir string) []string {
        let (expected, errors) = ContractGenerator.GenerateFiles(schemaDir)
        if errors.Length != 0 || expected == nil {
            return errors
        }
        if !Directory.Exists(goldenDir) {
            return []string{"GOLDEN directory missing: '$goldenDir'. Run 'Galaxy.SchemaGen golden --update' to generate committed goldens."}
        }

        let diagnostics = List[string]()
        let actualFiles = SortedDictionary[string, string](StringComparer.Ordinal)
        for fullPath in Directory.EnumerateFiles(goldenDir, "*", SearchOption.AllDirectories) {
            let relative = Path.GetRelativePath(goldenDir, fullPath).Replace('\\', '/')
            actualFiles[relative] = fullPath
        }

        for name, expectedBytes in expected {
            if !actualFiles.TryGetValue(name, out let actualPath) {
                diagnostics.Add("GOLDEN missing '$name': expected ${expectedBytes.Length} byte(s). Run 'Galaxy.SchemaGen golden --update'.")
                continue
            }
            let actualBytes = File.ReadAllBytes(actualPath)
            if !actualBytes.SequenceEqual(expectedBytes) {
                diagnostics.Add(DescribeMismatch(name, expectedBytes, actualBytes))
            }
        }

        for relative, _ in actualFiles {
            if !expected.ContainsKey(relative) {
                diagnostics.Add("GOLDEN unexpected '$relative': file is not produced by the generator. Run 'Galaxy.SchemaGen golden --update'.")
            }
        }

        return diagnostics.ToArray()
    }

    public func Update(schemaDir string, goldenDir string) []string {
        let (expected, errors) = ContractGenerator.GenerateFiles(schemaDir)
        if errors.Length != 0 || expected == nil {
            return errors
        }
        let _ = Directory.CreateDirectory(goldenDir)
        for name, bytes in expected {
            let path = Path.Combine(goldenDir, name)
            if !File.Exists(path) || !File.ReadAllBytes(path).SequenceEqual(bytes) {
                File.WriteAllBytes(path, bytes)
            }
        }
        for fullPath in Directory.EnumerateFiles(goldenDir, "*.g.gs", SearchOption.TopDirectoryOnly) {
            let name = Path.GetFileName(fullPath)
            if !expected.ContainsKey(name) {
                File.Delete(fullPath)
            }
        }
        return Array.Empty[string]()
    }

    private func DescribeMismatch(name string, expectedBytes []uint8, actualBytes []uint8) string {
        let expectedText = Encoding.UTF8.GetString(expectedBytes)
        let actualText = Encoding.UTF8.GetString(actualBytes)
        if actualText.Replace("\r\n", "\n") == expectedText {
            return "GOLDEN mismatch '$name': line endings differ (expected LF, found CRLF; expected ${expectedBytes.Length} byte(s), actual ${actualBytes.Length} byte(s))."
        }
        let expectedLines = expectedText.Split('\n')
        let actualLines = actualText.Split('\n')
        let limit = Math.Max(expectedLines.Length, actualLines.Length)
        for i in 0 ... limit {
            let exp = if i < expectedLines.Length { expectedLines[i] } else { "<EOF>" }
            let act = if i < actualLines.Length { actualLines[i] } else { "<EOF>" }
            if exp != act {
                let lineNumber = i + 1
                return "GOLDEN mismatch '$name' at line $lineNumber (expected ${expectedBytes.Length} byte(s), actual ${actualBytes.Length} byte(s)):\n  expected: $exp\n  actual:   $act"
            }
        }
        return "GOLDEN mismatch '$name': byte contents differ (expected ${expectedBytes.Length} byte(s), actual ${actualBytes.Length} byte(s))."
    }
}
