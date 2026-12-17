package Galaxy.Spikes.S6.Tests

import Galaxy.Testing.Common
import System
import System.Collections.Generic
import System.Globalization
import System.IO
import System.Linq
import System.Runtime.InteropServices
import System.Text
import System.Threading.Tasks

public data class ExportTableReport(
    InspectorCommand string,
    RawOutput string,
    GalaxyRuntimeExports []string,
    UserDefinedExports []string
)

internal data class WindowsVcVars(
    VcVarsBatPath string,
    ArchArg string
)

public shared class NativeToolchain {
    public let ExpectedGalaxyExports []string = []string{
        "galaxy_runtime_connection_close",
        "galaxy_runtime_connection_open",
        "galaxy_runtime_connection_write",
        "galaxy_runtime_host_shutdown",
        "galaxy_runtime_host_start"
    }

    public func FindPublishedSharedLibrary(publishDir string, assemblyName string) string {
        let candidates = List[string]()
        if OperatingSystem.IsWindows() {
            candidates.Add(Path.Combine(publishDir, "$assemblyName.dll"))
        } else if OperatingSystem.IsMacOS() {
            candidates.Add(Path.Combine(publishDir, "lib$assemblyName.dylib"))
            candidates.Add(Path.Combine(publishDir, "$assemblyName.dylib"))
        } else {
            candidates.Add(Path.Combine(publishDir, "lib$assemblyName.so"))
            candidates.Add(Path.Combine(publishDir, "$assemblyName.so"))
        }

        for candidate in candidates {
            if File.Exists(candidate) {
                return candidate
            }
        }

        let files = if Directory.Exists(publishDir) {
            string.Join(", ", Directory.EnumerateFiles(publishDir).Select(p -> Path.GetFileName(p)))
        } else {
            "<directory does not exist>"
        }
        throw FileNotFoundException(
            "Could not find NativeAOT shared library for '$assemblyName' in '$publishDir'. Files present: $files"
        )
    }

    public func GetExtraNativeAotPublishArgs() []string {
        if OperatingSystem.IsLinux() {
            if TryFindOnPath("clang") == nil && TryFindOnPath("gcc") != nil {
                return []string{"-p:CppCompilerAndLinker=gcc"}
            }
        }
        return Array.Empty[string]()
    }

    public async func CompileHarnessAsync(
        sourcePath string,
        outputExePath string,
        scratchDir string
    ) Task {
        let _ = Directory.CreateDirectory(scratchDir)
        if OperatingSystem.IsWindows() {
            await CompileHarnessWindowsAsync(sourcePath, outputExePath, scratchDir)
            return
        }

        let compiler = TryFindOnPath("cc") ?? TryFindOnPath("clang") ?? TryFindOnPath("gcc")
        if compiler == nil {
            throw InvalidOperationException("No Unix C compiler found on PATH (tried cc, clang, gcc).")
        }

        let opts = ChildProcessOptions(compiler)
        opts.WorkingDirectory = scratchDir
        opts.Timeout = TimeSpan.FromMinutes(2)
        opts.Arguments.Add("-std=c11")
        opts.Arguments.Add("-Wall")
        opts.Arguments.Add("-Wextra")
        opts.Arguments.Add("-Werror")
        opts.Arguments.Add("-O2")
        opts.Arguments.Add("-pthread")
        opts.Arguments.Add(sourcePath)
        opts.Arguments.Add("-o")
        opts.Arguments.Add(outputExePath)
        if OperatingSystem.IsLinux() {
            opts.Arguments.Add("-ldl")
        }

        let result = await ChildProcessRunner.RunAsync(opts)
        if result.ExitCode != 0 || !File.Exists(outputExePath) {
            throw InvalidOperationException(
                "Compiling C harness failed (exit=${result.ExitCode}).\nSTDOUT:\n${result.StdoutUtf8}\nSTDERR:\n${result.StderrUtf8}"
            )
        }
    }

    public async func InspectExportsAsync(sharedLibPath string, scratchDir string) Task[ExportTableReport] {
        let _ = Directory.CreateDirectory(scratchDir)
        if OperatingSystem.IsWindows() {
            return await InspectExportsWindowsAsync(sharedLibPath, scratchDir)
        }
        if OperatingSystem.IsMacOS() {
            return await InspectExportsMacOsAsync(sharedLibPath, scratchDir)
        }
        return await InspectExportsLinuxAsync(sharedLibPath, scratchDir)
    }

    private async func InspectExportsLinuxAsync(sharedLibPath string, scratchDir string) Task[ExportTableReport] {
        let nm = TryFindOnPath("nm") ?? "nm"
        let opts = ChildProcessOptions(nm)
        opts.WorkingDirectory = scratchDir
        opts.Timeout = TimeSpan.FromMinutes(1)
        opts.Arguments.Add("-D")
        opts.Arguments.Add("--defined-only")
        opts.Arguments.Add(sharedLibPath)

        let result = await ChildProcessRunner.RunAsync(opts)
        if result.ExitCode != 0 {
            throw InvalidOperationException(
                "nm -D --defined-only failed (exit=${result.ExitCode}).\nSTDOUT:\n${result.StdoutUtf8}\nSTDERR:\n${result.StderrUtf8}"
            )
        }

        let galaxyExports = HashSet[string](StringComparer.Ordinal)
        let userExports = HashSet[string](StringComparer.Ordinal)
        let lines = result.StdoutUtf8.Replace("\r\n", "\n").Split('\n')
        for rawLine in lines {
            let line = rawLine.Trim()
            if line.Length == 0 {
                continue
            }
            let tokens = line.Split([]char{' ', '\t'}, StringSplitOptions.RemoveEmptyEntries)
            if tokens.Length < 2 {
                continue
            }
            let symType = tokens[tokens.Length - 2]
            var name = tokens[tokens.Length - 1]
            let atIdx = name.IndexOf('@')
            if atIdx >= 0 {
                name = name.Substring(0, atIdx)
            }
            if name.Length == 0 {
                continue
            }
            if name.StartsWith("galaxy_runtime_", StringComparison.Ordinal) {
                let _ = galaxyExports.Add(name)
            }
            if symType == "T" || symType == "W" || (symType == "D" && name != "DotNetRuntimeContractDescriptor") {
                if name != "_init" && name != "_fini" {
                    let _ = userExports.Add(name)
                }
            }
        }

        let sortedGalaxy = galaxyExports.OrderBy(s -> s, StringComparer.Ordinal).ToArray()
        let sortedUser = userExports.OrderBy(s -> s, StringComparer.Ordinal).ToArray()
        return ExportTableReport("nm -D --defined-only", result.StdoutUtf8, sortedGalaxy, sortedUser)
    }

    private async func InspectExportsMacOsAsync(sharedLibPath string, scratchDir string) Task[ExportTableReport] {
        let nm = TryFindOnPath("nm") ?? "nm"
        let opts = ChildProcessOptions(nm)
        opts.WorkingDirectory = scratchDir
        opts.Timeout = TimeSpan.FromMinutes(1)
        opts.Arguments.Add("-gU")
        opts.Arguments.Add(sharedLibPath)

        let result = await ChildProcessRunner.RunAsync(opts)
        if result.ExitCode != 0 {
            throw InvalidOperationException(
                "nm -gU failed (exit=${result.ExitCode}).\nSTDOUT:\n${result.StdoutUtf8}\nSTDERR:\n${result.StderrUtf8}"
            )
        }

        let galaxyExports = HashSet[string](StringComparer.Ordinal)
        let userExports = HashSet[string](StringComparer.Ordinal)
        let lines = result.StdoutUtf8.Replace("\r\n", "\n").Split('\n')
        for rawLine in lines {
            let line = rawLine.Trim()
            if line.Length == 0 {
                continue
            }
            let tokens = line.Split([]char{' ', '\t'}, StringSplitOptions.RemoveEmptyEntries)
            if tokens.Length < 2 {
                continue
            }
            let symType = tokens[tokens.Length - 2]
            var name = tokens[tokens.Length - 1]
            if name.StartsWith("_", StringComparison.Ordinal) {
                name = name.Substring(1)
            }
            if name.Length == 0 {
                continue
            }
            if name.StartsWith("galaxy_runtime_", StringComparison.Ordinal) {
                let _ = galaxyExports.Add(name)
            }
            // NativeAOT places exported managed code in Mach-O __TEXT,__managedcode,
            // which nm -gU reports with section symbol type 'S' (other section) rather than 'T'.
            if symType == "T" || symType == "S" || (symType == "D" && name != "DotNetRuntimeContractDescriptor") {
                let _ = userExports.Add(name)
            }
        }

        let sortedGalaxy = galaxyExports.OrderBy(s -> s, StringComparer.Ordinal).ToArray()
        let sortedUser = userExports.OrderBy(s -> s, StringComparer.Ordinal).ToArray()
        return ExportTableReport("nm -gU", result.StdoutUtf8, sortedGalaxy, sortedUser)
    }

    private async func CompileHarnessWindowsAsync(
        sourcePath string,
        outputExePath string,
        scratchDir string
    ) Task {
        let objPath = Path.Combine(scratchDir, "harness.obj")
        if let vcvars = await TryResolveWindowsVcVarsAsync(scratchDir) {
            let cmdPath = Path.Combine(scratchDir, "compile-harness.cmd")
            let script =
                "@echo off\r\n" +
                "call \"${vcvars.VcVarsBatPath}\" ${vcvars.ArchArg} >nul\r\n" +
                "if errorlevel 1 exit /b %errorlevel%\r\n" +
                "cl /nologo /W4 /WX /O2 /std:c11 /D_CRT_SECURE_NO_WARNINGS \"$sourcePath\" \"/Fo$objPath\" \"/Fe$outputExePath\"\r\n" +
                "exit /b %errorlevel%\r\n"
            File.WriteAllText(cmdPath, script, UTF8Encoding(false))

            let opts = ChildProcessOptions("cmd.exe")
            opts.WorkingDirectory = scratchDir
            opts.Timeout = TimeSpan.FromMinutes(2)
            opts.Arguments.Add("/d")
            opts.Arguments.Add("/s")
            opts.Arguments.Add("/c")
            opts.Arguments.Add(cmdPath)

            let result = await ChildProcessRunner.RunAsync(opts)
            if result.ExitCode != 0 || !File.Exists(outputExePath) {
                throw InvalidOperationException(
                    "MSVC cl.exe compilation failed (exit=${result.ExitCode}).\nSTDOUT:\n${result.StdoutUtf8}\nSTDERR:\n${result.StderrUtf8}"
                )
            }
            return
        }

        if let cl = TryFindOnPath("cl.exe") {
            let opts = ChildProcessOptions(cl)
            opts.WorkingDirectory = scratchDir
            opts.Timeout = TimeSpan.FromMinutes(2)
            opts.Arguments.Add("/nologo")
            opts.Arguments.Add("/W4")
            opts.Arguments.Add("/WX")
            opts.Arguments.Add("/O2")
            opts.Arguments.Add("/std:c11")
            opts.Arguments.Add("/D_CRT_SECURE_NO_WARNINGS")
            opts.Arguments.Add(sourcePath)
            opts.Arguments.Add("/Fo$objPath")
            opts.Arguments.Add("/Fe$outputExePath")
            let result = await ChildProcessRunner.RunAsync(opts)
            if result.ExitCode != 0 || !File.Exists(outputExePath) {
                throw InvalidOperationException(
                    "cl.exe compilation failed (exit=${result.ExitCode}).\nSTDOUT:\n${result.StdoutUtf8}\nSTDERR:\n${result.StderrUtf8}"
                )
            }
            return
        }

        if let clang = TryFindOnPath("clang.exe") {
            let opts = ChildProcessOptions(clang)
            opts.WorkingDirectory = scratchDir
            opts.Timeout = TimeSpan.FromMinutes(2)
            opts.Arguments.Add("-std=c11")
            opts.Arguments.Add("-Wall")
            opts.Arguments.Add("-Wextra")
            opts.Arguments.Add("-Werror")
            opts.Arguments.Add("-O2")
            opts.Arguments.Add("-D_CRT_SECURE_NO_WARNINGS")
            opts.Arguments.Add(sourcePath)
            opts.Arguments.Add("-lshell32")
            opts.Arguments.Add("-o")
            opts.Arguments.Add(outputExePath)
            let result = await ChildProcessRunner.RunAsync(opts)
            if result.ExitCode != 0 || !File.Exists(outputExePath) {
                throw InvalidOperationException(
                    "clang.exe compilation failed (exit=${result.ExitCode}).\nSTDOUT:\n${result.StdoutUtf8}\nSTDERR:\n${result.StderrUtf8}"
                )
            }
            return
        }

        throw InvalidOperationException("No Windows C compiler found (tried vswhere/vcvarsall cl.exe, cl.exe on PATH, clang.exe on PATH).")
    }

    private async func InspectExportsWindowsAsync(sharedLibPath string, scratchDir string) Task[ExportTableReport] {
        var rawOutput = ""
        if let vcvars = await TryResolveWindowsVcVarsAsync(scratchDir) {
            let cmdPath = Path.Combine(scratchDir, "inspect-exports-${Guid.NewGuid():N}.cmd")
            let script =
                "@echo off\r\n" +
                "call \"${vcvars.VcVarsBatPath}\" ${vcvars.ArchArg} >nul\r\n" +
                "if errorlevel 1 exit /b %errorlevel%\r\n" +
                "dumpbin /nologo /exports \"$sharedLibPath\"\r\n" +
                "exit /b %errorlevel%\r\n"
            File.WriteAllText(cmdPath, script, UTF8Encoding(false))

            let opts = ChildProcessOptions("cmd.exe")
            opts.WorkingDirectory = scratchDir
            opts.Timeout = TimeSpan.FromMinutes(1)
            opts.Arguments.Add("/d")
            opts.Arguments.Add("/s")
            opts.Arguments.Add("/c")
            opts.Arguments.Add(cmdPath)
            let result = await ChildProcessRunner.RunAsync(opts)
            if result.ExitCode != 0 {
                throw InvalidOperationException(
                    "dumpbin /exports failed (exit=${result.ExitCode}).\nSTDOUT:\n${result.StdoutUtf8}\nSTDERR:\n${result.StderrUtf8}"
                )
            }
            rawOutput = result.StdoutUtf8
        } else if let dumpbin = TryFindOnPath("dumpbin.exe") {
            let opts = ChildProcessOptions(dumpbin)
            opts.WorkingDirectory = scratchDir
            opts.Timeout = TimeSpan.FromMinutes(1)
            opts.Arguments.Add("/nologo")
            opts.Arguments.Add("/exports")
            opts.Arguments.Add(sharedLibPath)
            let result = await ChildProcessRunner.RunAsync(opts)
            if result.ExitCode != 0 {
                throw InvalidOperationException(
                    "dumpbin /exports failed (exit=${result.ExitCode}).\nSTDOUT:\n${result.StdoutUtf8}\nSTDERR:\n${result.StderrUtf8}"
                )
            }
            rawOutput = result.StdoutUtf8
        } else {
            throw InvalidOperationException("dumpbin.exe not found via vswhere or PATH.")
        }

        let galaxyExports = HashSet[string](StringComparer.Ordinal)
        let userExports = HashSet[string](StringComparer.Ordinal)
        let lines = rawOutput.Replace("\r\n", "\n").Split('\n')
        var inTable = false
        for rawLine in lines {
            let line = rawLine.Trim()
            if !inTable {
                if line.Contains("ordinal", StringComparison.OrdinalIgnoreCase) &&
                   line.Contains("hint", StringComparison.OrdinalIgnoreCase) &&
                   line.Contains("RVA", StringComparison.OrdinalIgnoreCase) &&
                   line.Contains("name", StringComparison.OrdinalIgnoreCase) {
                    inTable = true
                }
                continue
            }
            if line.Equals("Summary", StringComparison.OrdinalIgnoreCase) {
                break
            }
            if line.Length == 0 {
                continue
            }
            let tokens = line.Split([]char{' ', '\t'}, StringSplitOptions.RemoveEmptyEntries)
            if tokens.Length < 4 {
                continue
            }
            if !int32.TryParse(tokens[0], NumberStyles.Integer, CultureInfo.InvariantCulture, out _) {
                continue
            }
            if !int32.TryParse(tokens[1], NumberStyles.HexNumber, CultureInfo.InvariantCulture, out _) {
                continue
            }
            let name = tokens[3]
            if name.StartsWith("galaxy_runtime_", StringComparison.Ordinal) {
                let _ = galaxyExports.Add(name)
            }
            if name != "DotNetRuntimeContractDescriptor" {
                let _ = userExports.Add(name)
            }
        }

        let sortedGalaxy = galaxyExports.OrderBy(s -> s, StringComparer.Ordinal).ToArray()
        let sortedUser = userExports.OrderBy(s -> s, StringComparer.Ordinal).ToArray()
        return ExportTableReport("dumpbin /exports", rawOutput, sortedGalaxy, sortedUser)
    }

    private async func TryResolveWindowsVcVarsAsync(scratchDir string) Task[WindowsVcVars?] {
        let vswhereCandidates = []string{
            Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86),
                "Microsoft Visual Studio",
                "Installer",
                "vswhere.exe"
            ),
            Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles),
                "Microsoft Visual Studio",
                "Installer",
                "vswhere.exe"
            )
        }

        var vswhere string? = nil
        for candidate in vswhereCandidates {
            if !string.IsNullOrWhiteSpace(candidate) && File.Exists(candidate) {
                vswhere = candidate
                break
            }
        }
        if vswhere == nil {
            return nil
        }

        let isArm64 = RuntimeInformation.OSArchitecture == Architecture.Arm64
        let requiredComponent = if isArm64 {
            "Microsoft.VisualStudio.Component.VC.Tools.ARM64"
        } else {
            "Microsoft.VisualStudio.Component.VC.Tools.x86.x64"
        }

        var installPath = await RunVsWhereAsync(vswhere, requiredComponent, scratchDir)
        if installPath == nil {
            installPath = await RunVsWhereAsync(vswhere, nil, scratchDir)
        }
        if installPath == nil {
            return nil
        }

        let vcvarsBat = Path.Combine(installPath, "VC", "Auxiliary", "Build", "vcvarsall.bat")
        if !File.Exists(vcvarsBat) {
            return nil
        }

        var archArg = "amd64"
        if isArm64 {
            let msvcRoot = Path.Combine(installPath, "VC", "Tools", "MSVC")
            var hasNativeArm64Host = false
            var hasX64ToArm64Host = false
            if Directory.Exists(msvcRoot) {
                for verDir in Directory.EnumerateDirectories(msvcRoot) {
                    if File.Exists(Path.Combine(verDir, "bin", "Hostarm64", "arm64", "cl.exe")) {
                        hasNativeArm64Host = true
                    }
                    if File.Exists(Path.Combine(verDir, "bin", "Hostx64", "arm64", "cl.exe")) {
                        hasX64ToArm64Host = true
                    }
                }
            }
            archArg = if hasNativeArm64Host {
                "arm64"
            } else if hasX64ToArm64Host {
                "amd64_arm64"
            } else {
                "arm64"
            }
        }

        return WindowsVcVars(vcvarsBat, archArg)
    }

    private async func RunVsWhereAsync(vswherePath string, requiredComponent string?, scratchDir string) Task[string?] {
        let opts = ChildProcessOptions(vswherePath)
        opts.WorkingDirectory = scratchDir
        opts.Timeout = TimeSpan.FromSeconds(30)
        opts.Arguments.Add("-latest")
        opts.Arguments.Add("-products")
        opts.Arguments.Add("*")
        if let component = requiredComponent {
            opts.Arguments.Add("-requires")
            opts.Arguments.Add(component)
        }
        opts.Arguments.Add("-property")
        opts.Arguments.Add("installationPath")

        let result = await ChildProcessRunner.RunAsync(opts)
        if result.ExitCode != 0 {
            return nil
        }
        let lines = result.StdoutUtf8.Replace("\r\n", "\n").Split('\n')
        for raw in lines {
            let trimmed = raw.Trim()
            if trimmed.Length > 0 && Directory.Exists(trimmed) {
                return trimmed
            }
        }
        return nil
    }

    public func TryFindOnPath(toolName string) string? {
        let pathEnv = Environment.GetEnvironmentVariable("PATH")
        if pathEnv == nil || string.IsNullOrWhiteSpace(pathEnv) {
            return nil
        }
        let dirs = pathEnv.Split(Path.PathSeparator, StringSplitOptions.RemoveEmptyEntries)
        for dir in dirs {
            let trimmed = dir.Trim()
            if trimmed.Length == 0 {
                continue
            }
            let candidate = Path.Combine(trimmed, toolName)
            if File.Exists(candidate) {
                return candidate
            }
        }
        return nil
    }
}
