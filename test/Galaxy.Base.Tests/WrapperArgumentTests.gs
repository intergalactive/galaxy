package Galaxy.Base.Tests

import Galaxy.Base.Configuration
import Galaxy.Base.IO
import Galaxy.Base.Protocol
import Galaxy.Base.Time
import Galaxy.Runtime.Host
import Galaxy.Testing.Common
import System
import System.Collections.Generic
import System.Diagnostics
import System.IO
import System.Linq
import System.Security.AccessControl
import System.Security.Principal
import System.Text
import System.Text.Json
import System.Threading.Tasks
import Xunit

public class WrapperArgumentTests {
    @Fact
    public func ArgumentFailuresUseExactCatalogText() {
        let schema = "--print-schema takes one of api, session-events, lifecycle-diagnostics or bundle, and no other argument"
        let rows = [](string, []string, string){
            ("S01-002", []string{"--yolo"}, "unsupported argument '--yolo'"),
            ("S01-002", []string{"--config-dir", "x"}, "unsupported argument '--config-dir'"),
            ("S01-005", []string{"--port=90", "--stdio"}, "--stdio cannot be combined with --port"),
            ("S01-004", []string{"--stdio", "--port=-1", "--no-color"}, "invalid port '-1'; expected an integer from 0 through 65535"),
            ("S01-002", []string{"--stdio=true"}, "unsupported argument '--stdio=true'"),
            ("S01-002", []string{"--no-color", "--yolo"}, "unsupported argument '--no-color'"),
            ("S01-002", []string{"--framing=xml", "--yolo"}, "unsupported argument '--yolo'"),
            ("S01-003", []string{"--data-dir"}, "missing value for --data-dir"),
            ("S01-003", []string{"--log-level", "--yolo"}, "missing value for --log-level"),
            ("S01-003", []string{"--config-source="}, "missing value for --config-source"),
            ("S01-061", []string{"--print-schema", "api", "--stdio"}, schema),
            ("S01-061", []string{"--print-schema", "remote"}, schema),
            ("S01-061", []string{"--print-schema=api", "--print-schema=bundle"}, schema),
            ("S01-056", []string{"--framing", "xml"}, "invalid --framing 'xml'; expected content-length or ndjson")
        }
        for (id, args, expected) in rows { AssertError(id, args, expected) }
    }

    @Fact
    public async func ExecutableEscapesWholeUnknownTokenAndEmitsOnlyOneLine() Task {
        let token = "--unknown=line\nbreak\r\t\\\"\u0001\u007F\u0085\u2028\u2029é"
        let encoded = "--unknown=line\\nbreak\\r\\t\\\\\\\"\\u0001\\u007F\\u0085\\u2028\\u2029é"
        let (_, diagnostic) = WrapperArguments.Parse([]string{token, "--log-level=loud"})
        Assert.Equal("S01-002", diagnostic!!.Id)
        // NUL and other code points that a launcher may reject are covered in-process.
        AssertError("S01-002", []string{token, "--log-level=loud"}, "unsupported argument '$encoded'")
        let processToken = token.Replace("\u0001", "")
        let expected = encoded.Replace("\\u0001", "")
        let options = ChildProcessOptions(RepoPaths.ResolveDotnetPath())
        options.Arguments.Add(WrapperDll())
        options.Arguments.Add(processToken)
        options.Arguments.Add("--log-level=loud")
        let result = await ChildProcessRunner.RunAsync(options)
        Assert.Equal(1, result.ExitCode)
        Assert.Empty(result.StdoutUtf8)
        Assert.Equal("galaxy-runtime: unsupported argument '$expected'" + Environment.NewLine, result.StderrUtf8)
        using let recovered = JsonDocument.Parse("\"" + expected + "\"")
        Assert.Equal(processToken, recovered.RootElement.GetString())
        AssertError("S01-002", []string{"--unknown=\0"}, "unsupported argument '--unknown=\\u0000'")
    }

    @Fact
    public func Utf8ReporterEscapesUnpairedSurrogatesAndPreservesPairs() {
        let token = "--unknown=" + Convert.ToChar(0xDCFF) + Convert.ToChar(0xD800) + "😀" + Convert.ToChar(0xDBFF)
        let (_, diagnostic) = WrapperArguments.Parse([]string{token})
        Assert.Equal("S01-002", diagnostic!!.Id)
        // A launcher can transcode malformed UTF-16 before it reaches Main.
        using let stderr = MemoryStream()
        Assert.Equal(1, diagnostic!!.ReportUtf8(stderr))
        let expected = Encoding.UTF8.GetBytes("galaxy-runtime: unsupported argument '--unknown=\\uDCFF\\uD800😀\\uDBFF'" +
            Environment.NewLine)
        Assert.Equal[uint8](expected, stderr.ToArray())
    }

    @Theory
    @InlineData("file", false)
    @InlineData("encrypted-file", false)
    @InlineData("encrypted-file", true)
    @InlineData("os-keychain", false)
    public async func ExecutableRejectsFutureSecretStores(value string, withKeySources bool) Task {
        using let temp = TestTempDirectory("wrapper-store")
        let data = PrivateDataDirectory(temp)
        let args = List[string]{ "--data-dir", data, "--secret-store", value }
        if withKeySources {
            args.Add("--secret-store-key")
            args.Add(if OperatingSystem.IsWindows() { "dpapi" } else { "fd:3" })
            args.Add("--secret-store-new-key=file:" + temp.ChildPath("absent-passphrase"))
        }
        let (_, diagnostic) = WrapperArguments.Parse(args.ToArray())
        let reason = "this build has no backend for the selected secret store"
        let (id, message) = switch value {
            case "os-keychain": ("S01-041", "the OS keychain is unavailable: $reason")
            case "encrypted-file": ("S01-064",
                "Cannot open the encrypted secret store in ${LaunchDiagnostic.Escape(data)}/secrets: $reason.")
            default: ("S01-026", "Failed to configure standalone runtime: the file secret store is unavailable: $reason")
        }
        Assert.Equal(id, diagnostic!!.Id)
        let options = ChildProcessOptions(RepoPaths.ResolveDotnetPath())
        options.Arguments.Add(WrapperDll())
        for arg in args { options.Arguments.Add(arg) }
        let result = await ChildProcessRunner.RunAsync(options)
        Assert.Equal(1, result.ExitCode)
        Assert.Empty(result.StdoutBytes)
        Assert.Equal("galaxy-runtime: " + message + Environment.NewLine, result.StderrUtf8)
    }

    @Theory
    @InlineData("encrypted-file", "--secret-store-key", "fd:-1")
    @InlineData("encrypted-file", "--secret-store-new-key", "file:relative")
    @InlineData("memory", "--secret-store-new-key", nil)
    public func InvalidSecretKeySourcesFailBeforeBackendAvailability(store string, flag string, keySource string?) {
        using let temp = TestTempDirectory("wrapper-key")
        let data = PrivateDataDirectory(temp)
        let key = keySource ?? "file:" + temp.ChildPath("passphrase")
        let (_, diagnostic) = WrapperArguments.Parse([]string{"--data-dir", data, "--secret-store", store, flag, key})
        Assert.Equal("S01-065", diagnostic!!.Id)
        using let output = StringWriter()
        Assert.Equal(1, diagnostic!!.Report(output))
        Assert.Equal("galaxy-runtime: invalid $flag '${LaunchDiagnostic.Escape(key)}'; expected dpapi, fd:<n> or file:<absolute path>, together with --secret-store encrypted-file" +
            Environment.NewLine, output.ToString())
    }

    @Fact
    public func LaunchValidationReportsFirstFailureInContractOrder() {
        using let temp = TestTempDirectory("wrapper-options")
        let data = PrivateDataDirectory(temp)
        let missing = temp.ChildPath("missing")
        let escapedMissing = missing.Replace("\\", "\\\\")
        let rows = [](string, []string, string){
            ("S01-034", []string{"--log-level=loud"}, "--data-dir is required"),
            ("S01-035", []string{"--data-dir=relative", "--config-source=relative"}, "--data-dir requires an absolute path"),
            ("S01-036", []string{"--data-dir", missing, "--config-source=relative"}, "data directory '$escapedMissing' does not exist or is not a directory"),
            ("S01-038", []string{"--data-dir", data, "--config-source=relative", "--secret-store=loud"}, "--config-source requires an absolute path"),
            ("S01-039", []string{"--data-dir", data, "--config-source", missing, "--secret-store=loud"}, "config source '$escapedMissing' does not exist or is not a directory"),
            ("S01-040", []string{"--data-dir", data, "--secret-store=loud", "--proxy-mode=loud"}, "invalid --secret-store 'loud'; expected memory, file, encrypted-file or os-keychain"),
            ("S01-047", []string{"--data-dir", data, "--proxy-mode=x\n", "--offline-allow-host=example.org"}, "invalid --proxy-mode 'x\\n'; expected environment"),
            ("S01-062", []string{"--data-dir", data, "--offline-allow-host=example.org", "--log-level=loud"}, "invalid --offline-allow-host 'example.org'; it needs --offline and a host name or IP literal with an optional port"),
            ("S01-062", []string{"--offline", "--data-dir", data, "--offline-allow-host=[::1]:65536"}, "invalid --offline-allow-host '[::1]:65536'; it needs --offline and a host name or IP literal with an optional port"),
            ("S01-062", []string{"--offline", "--data-dir", data, "--offline-allow-host=bad\u2028host"}, "invalid --offline-allow-host 'bad\\u2028host'; it needs --offline and a host name or IP literal with an optional port"),
            ("S01-062", []string{"--offline", "--data-dir", data, "--offline-allow-host=bad_host"}, "invalid --offline-allow-host 'bad_host'; it needs --offline and a host name or IP literal with an optional port"),
            ("S01-074", []string{"--data-dir", data, "--log-level", "loud"}, "invalid --log-level 'loud'; expected none, error, warn, info, debug or trace")
        }
        for (id, args, expected) in rows { AssertError(id, args, expected) }
        Assert.False(Directory.Exists(missing))
    }

    @Fact
    public func ReplayLaunchFailuresLeaveDataDirectoryUntouched() {
        using let temp = TestTempDirectory("wrapper-replay")
        let data = PrivateDataDirectory(temp)
        let missingDir = temp.ChildPath("missing")
        let missing = Path.Combine(missingDir, "missing.galaxy-replay.yaml")
        let invalid = temp.ChildPath("invalid.galaxy-replay.yaml")
        let large = temp.ChildPath("large.galaxy-replay.yaml")
        File.WriteAllText(invalid, "format: 2\nruntimeVersion: test\n")
        {
            using let stream = File.Create(large)
            stream.SetLength(64L * 1024L * 1024L + 1L)
        }
        let rows = [](string, []string, string){
            ("S01-066", []string{"--replay", "relative", "--log-level", "loud"}, "--replay requires an absolute path"),
            ("S01-067", []string{"--replay", missing}, "replay file '${LaunchDiagnostic.Escape(missing)}' does not exist"),
            ("S01-068", []string{"--replay", missing, "--replay-mode", "record"},
                "replay directory '${LaunchDiagnostic.Escape(missingDir)}' does not exist"),
            ("S01-069", []string{"--replay", invalid}, "invalid replay file '${LaunchDiagnostic.Escape(invalid)}': unsupported format 2"),
            ("S01-069", []string{"--replay", large}, "invalid replay file '${LaunchDiagnostic.Escape(large)}': larger than 64 MiB"),
            ("S01-069", []string{"--replay", invalid, "--replay-mode=record"},
                "invalid replay file '${LaunchDiagnostic.Escape(invalid)}': unsupported format 2"),
            ("S01-070", []string{"--replay-mode", "replay"}, "--replay-mode requires --replay"),
            ("S01-071", []string{"--replay", invalid, "--replay-mode=REPLAY\n"},
                "invalid --replay-mode 'REPLAY\\n'; expected replay, record or rerecord"),
            ("S01-072", []string{"--offline", "--replay", invalid, "--replay-mode=rerecord"},
                "--replay-mode rerecord cannot be combined with --offline"),
            ("S01-002", []string{"--replay", invalid, "--replay-mode=rerecord"}, "unsupported argument '--replay-mode=rerecord'"),
            ("S01-002", []string{"--replay", temp.ChildPath("new.galaxy-replay.yaml"), "--replay-mode=record"},
                "unsupported argument '--replay-mode=record'")
        }
        for (id, flags, expected) in rows {
            let args = List[string]{"--data-dir", data}
            args.AddRange(flags)
            AssertError(id, args.ToArray(), expected)
            Assert.Empty(Directory.EnumerateFileSystemEntries(data))
        }
    }

    @Fact
    public func DuplicateRecordingKeysTakePrecedenceOverCaptureErrorsWithoutWrites() {
        using let temp = TestTempDirectory("wrapper-replay-duplicate")
        let data = PrivateDataDirectory(temp)
        let file = temp.ChildPath("recording.galaxy-replay.yaml")
        let yaml = "format: 1\nruntimeVersion: test\nfuture:\n  - key: first\n    'key': second\n"
        File.WriteAllText(file, yaml)
        let original = File.ReadAllBytes(file)
        let expected = "invalid replay file '${LaunchDiagnostic.Escape(file)}': line 5: expected a unique string key"

        AssertError("S01-069", []string{"--data-dir", data, "--replay", file}, expected)
        AssertError("S01-069", []string{"--data-dir", data, "--replay", file, "--replay-mode=record"}, expected)
        AssertError("S01-069", []string{"--data-dir", data, "--replay", file, "--replay-mode=record", "--offline"}, expected)
        AssertError("S01-002", []string{"--data-dir", data, "--replay", file, "--replay-mode=rerecord"},
            "unsupported argument '--replay-mode=rerecord'")
        AssertError("S01-072", []string{"--data-dir", data, "--replay", file, "--replay-mode=rerecord", "--offline"},
            "--replay-mode rerecord cannot be combined with --offline")

        let missing = temp.ChildPath("new.galaxy-replay.yaml")
        AssertError("S01-002", []string{"--data-dir", data, "--replay", missing, "--replay-mode=record"},
            "unsupported argument '--replay-mode=record'")
        Assert.False(File.Exists(missing))
        Assert.Equal[byte](original, File.ReadAllBytes(file))
        Assert.Empty(Directory.EnumerateFileSystemEntries(data))
    }

    @Theory
    @InlineData("&anchor text", "Anchors")
    @InlineData("*anchor", "Aliases")
    @InlineData("!tag text", "Tags")
    public func ForbiddenRecordingConstructReportsSourceLine(value string, feature string) {
        using let temp = TestTempDirectory("wrapper-replay-yaml")
        let data = PrivateDataDirectory(temp)
        let file = temp.ChildPath("recording.galaxy-replay.yaml")
        File.WriteAllText(file, "format: 1\nruntimeVersion: test\nextra: $value\n")
        AssertError("S01-069", []string{"--data-dir", data, "--replay", file},
            "invalid replay file '${LaunchDiagnostic.Escape(file)}': YAML parse error at line 3, column 8: $feature not allowed by the selected profile.")
        Assert.Empty(Directory.EnumerateFileSystemEntries(data))
    }

    @Fact
    public func NonPrintableRecordingCharacterReportsSourceLine() {
        using let temp = TestTempDirectory("wrapper-replay-control")
        let data = PrivateDataDirectory(temp)
        let file = temp.ChildPath("recording.galaxy-replay.yaml")
        File.WriteAllText(file, "format: 1\nruntimeVersion: test\nextra: |-\n  first\n  x\u0001y\n")
        AssertError("S01-069", []string{"--data-dir", data, "--replay", file},
            "invalid replay file '${LaunchDiagnostic.Escape(file)}': YAML parse error at line 5, column 4: Character U+0001 is not permitted in YAML source; use an escape.")
        Assert.Empty(Directory.EnumerateFileSystemEntries(data))
    }

    @Fact
    public func LaunchValidationRejectsNulBeforeLookingUpDirectoryPaths() {
        using let temp = TestTempDirectory("wrapper-directory")
        let data = PrivateDataDirectory(temp)
        // A launcher cannot pass NUL, but an in-process caller can.
        let invalid = data + "\0missing"
        let escaped = data.Replace("\\", "\\\\") + "\\u0000missing"
        AssertError("S01-036", []string{"--data-dir", invalid},
            "data directory '$escaped' does not exist or is not a directory")
        AssertError("S01-036", []string{"--data-dir", invalid, "--data-dir", data},
            "data directory '$escaped' does not exist or is not a directory")
        AssertError("S01-039", []string{"--data-dir", data, "--config-source", invalid},
            "config source '$escaped' does not exist or is not a directory")
    }

    @OsFact(TestOs.Unix, "Uses Unix data-directory permission bits.")
    public func UnixLaunchValidationRejectsNonPrivateDataDirectory() {
        if OperatingSystem.IsWindows() { return }
        using let temp = TestTempDirectory("wrapper-directory")
        let data = PrivateDataDirectory(temp)
        File.SetUnixFileMode(data, UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute | UnixFileMode.GroupRead)
        AssertError("S01-037", []string{"--data-dir", data}, "unsafe data directory '$data': it must be owned by the current user and not accessible to group or others")
    }

    @SkippableTheory
    @InlineData(false, 1024)
    @InlineData(true, 32768)
    public func OverlongDataDirectoryReportsMissingRatherThanUnsafe(windows bool, length int32) {
        Skip.If(windows != OperatingSystem.IsWindows(), "Uses the native filename length limit for the selected platform.")
        using let temp = TestTempDirectory("wrapper-directory")
        let path = temp.ChildPath(String('x', length))
        // An extended Windows path reaches CreateFileW without managed normalization.
        let nativePath = if !windows { path }
                         else if path.StartsWith("\\\\", StringComparison.Ordinal) { "\\\\?\\UNC\\" + path.Substring(2) }
                         else { "\\\\?\\" + path }
        let escaped = nativePath.Replace("\\", "\\\\")
        AssertError("S01-036", []string{"--data-dir", nativePath}, "data directory '$escaped' does not exist or is not a directory")
    }

    @OsTheory(TestOs.Unix, "Uses Unix no-follow directory inspection.")
    @InlineData(false)
    @InlineData(true)
    public func UnixLaunchValidationAcceptsPlainPrivateDirectoryButNotFinalSymlink(symlink bool) {
        if OperatingSystem.IsWindows() { return }
        using let temp = TestTempDirectory("wrapper-directory")
        let data = PrivateDataDirectory(temp)
        if OperatingSystem.IsMacOS() { DarwinChmod("-N", data) }
        Assert.Equal(UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute, File.GetUnixFileMode(data))

        if symlink {
            let link = temp.ChildPath("link")
            let _ = Directory.CreateSymbolicLink(link, data)
            let argument = link + "/"
            AssertError("S01-037", []string{"--data-dir", argument},
                "unsafe data directory '$argument': it must be owned by the current user and not accessible to group or others")
        } else {
            let (plan, diagnostic) = WrapperArguments.Parse([]string{"--data-dir", data})
            Assert.Null(diagnostic)
            Assert.NotNull(plan)
        }
    }

    @SkippableFact
    public func DarwinLaunchValidationAcceptsDirectoryThatDeniesListing() {
        Skip.IfNot(OperatingSystem.IsMacOS(), "Needs a Darwin directory ACL.")
        Skip.If(UnixFilePermissions.EffectiveUser() == 0, "Root can bypass the deny-list ACL.")
        using let temp = TestTempDirectory("wrapper-directory")
        let data = PrivateDataDirectory(temp)
        DarwinChmod("+a", data, "everyone deny list")
        try {
            Assert.Throws[UnauthorizedAccessException](() -> { let _ = Directory.GetFileSystemEntries(data) })
            let (plan, diagnostic) = WrapperArguments.Parse([]string{"--data-dir", data})
            Assert.Null(diagnostic)
            Assert.NotNull(plan)
        } finally {
            DarwinChmod("-N", data)
        }
    }

    @OsTheory(TestOs.MacOS, "Needs Darwin ACLs independent of Unix mode bits.")
    @InlineData("everyone allow read", true)
    @InlineData("everyone deny write,file_inherit", true)
    @InlineData("everyone deny write", false)
    public func DarwinLaunchValidationChecksAclEvenWithPrivateMode(ace string, unsafeAcl bool) {
        if !OperatingSystem.IsMacOS() { return }
        using let temp = TestTempDirectory("wrapper-directory")
        let data = PrivateDataDirectory(temp)
        DarwinChmod("+a", data, ace)
        Assert.Equal(UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute, File.GetUnixFileMode(data))

        let args = []string{"--data-dir", data}
        if unsafeAcl {
            AssertError("S01-037", args,
                "unsafe data directory '$data': it must be owned by the current user and not accessible to group or others")
        } else {
            let (plan, diagnostic) = WrapperArguments.Parse(args)
            Assert.Null(diagnostic)
            Assert.NotNull(plan)
        }
    }

    private func DarwinChmod(option string, path string, ace string? = nil) {
        let chmod = ProcessStartInfo{FileName: "/bin/chmod", UseShellExecute: false}
        chmod.ArgumentList.Add(option)
        if ace != nil { chmod.ArgumentList.Add(ace) }
        chmod.ArgumentList.Add(path)
        using let process = Process.Start(chmod)!!
        Assert.True(process.WaitForExit(TestLiveness.Watchdog), "chmod did not finish.")
        Assert.Equal(0, process.ExitCode)
    }

    @OsTheory(TestOs.Windows, "Needs Windows discretionary ACLs.")
    @InlineData(false, false)
    @InlineData(true, false)
    @InlineData(true, true)
    public func WindowsLaunchValidationRejectsAccessGrantedToOtherUsers(inherit bool, inheritOnly bool) {
        if !OperatingSystem.IsWindows() { return }
        using let temp = TestTempDirectory("wrapper-directory")
        using let user = WindowsIdentity.GetCurrent()
        let parent = DirectoryInfo(PrivateDataDirectory(temp))
        let (_, privateError) = WrapperArguments.Parse([]string{"--data-dir", parent.FullName})
        Assert.Null(privateError)

        let access = FileSystemAclExtensions.GetAccessControl(parent, AccessControlSections.Access)
        let users = SecurityIdentifier(if inheritOnly { WellKnownSidType.WorldSid } else { WellKnownSidType.BuiltinUsersSid }, nil)
        let inheritance = if inherit { InheritanceFlags.ContainerInherit } else { InheritanceFlags.None }
        let propagation = if inheritOnly { PropagationFlags.InheritOnly } else { PropagationFlags.None }
        access.AddAccessRule(FileSystemAccessRule(users, FileSystemRights.Read | FileSystemRights.Write,
            inheritance, propagation, AccessControlType.Allow))
        FileSystemAclExtensions.SetAccessControl(parent, access)

        let data = if inherit && !inheritOnly {
            let child = parent.CreateSubdirectory("inherited")
            let security = FileSystemAclExtensions.GetAccessControl(child, AccessControlSections.Owner)
            security.SetOwner(user.User!!)
            FileSystemAclExtensions.SetAccessControl(child, security)
            child.FullName
        } else { parent.FullName }
        let escaped = data.Replace("\\", "\\\\")
        AssertError("S01-037", []string{"--data-dir", data},
            "unsafe data directory '$escaped': it must be owned by the current user and not accessible to group or others")
    }

    @OsFact(TestOs.Windows, "Needs Windows discretionary ACLs.")
    public func WindowsLaunchValidationAcceptsInheritOnlyCreatorOwner() {
        if !OperatingSystem.IsWindows() { return }
        using let temp = TestTempDirectory("wrapper-directory")
        let dir = DirectoryInfo(PrivateDataDirectory(temp))
        let creator = SecurityIdentifier(WellKnownSidType.CreatorOwnerSid, nil)
        let access = FileSystemAclExtensions.GetAccessControl(dir, AccessControlSections.Access)
        access.AddAccessRule(FileSystemAccessRule(creator, FileSystemRights.FullControl,
            InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit, PropagationFlags.InheritOnly,
            AccessControlType.Allow))
        FileSystemAclExtensions.SetAccessControl(dir, access)

        let rules = FileSystemAclExtensions.GetAccessControl(dir, AccessControlSections.Access)
            .GetAccessRules(true, false, typeof(SecurityIdentifier))
        Assert.Contains(rules.Cast[FileSystemAccessRule](), rule ->
            rule.IdentityReference.Equals(creator) && rule.PropagationFlags == PropagationFlags.InheritOnly)
        let (plan, diagnostic) = WrapperArguments.Parse([]string{"--data-dir", dir.FullName})
        Assert.Null(diagnostic)
        Assert.NotNull(plan)
    }

    @OsTheory(TestOs.Windows, "Constructs raw Windows DACLs, including absent and empty lists.")
    @InlineData("", false)
    @InlineData("D:", true)
    @InlineData("D:(A;OICI;FR;;;OW)", true)
    @InlineData("D:(A;;FR;;;CO)", false)
    @InlineData("D:(D;;FR;;;WD)(A;;FR;;;WD)", false)
    public func WindowsLaunchSecurityChecksRawDacl(dacl string, valid bool) {
        if !OperatingSystem.IsWindows() { return }
        using let user = WindowsIdentity.GetCurrent()
        let descriptor = if dacl == "" {
            RawSecurityDescriptor(ControlFlags.DiscretionaryAclPresent, user.User, nil, nil, nil)
        } else { RawSecurityDescriptor("O:" + user.User!!.Value + dacl) }
        Assert.Equal(valid, LaunchDirectory.WindowsOwnedAndPrivate(descriptor, user.User))
    }

    @OsTheory(TestOs.Windows, "Checks entries whose empty DACL does not grant attribute access.")
    @InlineData(true)
    @InlineData(false)
    public func WindowsLaunchSecurityChecksEntryWithEmptyDacl(directory bool) {
        if !OperatingSystem.IsWindows() { return }
        using let temp = TestTempDirectory("wrapper-directory")
        let data = PrivateDataDirectory(temp)
        if !directory {
            using let user = WindowsIdentity.GetCurrent()
            let path = Path.Combine(data, "file")
            File.WriteAllText(path, "")
            let file = FileInfo(path)
            let original = FileSystemAclExtensions.GetAccessControl(file, AccessControlSections.Access)
            let empty = FileSecurity()
            empty.SetSecurityDescriptorSddlForm("D:P", AccessControlSections.Access)
            empty.SetOwner(user.User!!)
            FileSystemAclExtensions.SetAccessControl(file, empty)
            try {
                let escaped = path.Replace("\\", "\\\\")
                AssertError("S01-036", []string{"--data-dir", path},
                    "data directory '$escaped' does not exist or is not a directory")
            } finally {
                FileSystemAclExtensions.SetAccessControl(file, original)
            }
            return
        }
        let dir = DirectoryInfo(data)
        let original = FileSystemAclExtensions.GetAccessControl(dir, AccessControlSections.Access)
        let empty = DirectorySecurity()
        empty.SetSecurityDescriptorSddlForm("D:P", AccessControlSections.Access)
        FileSystemAclExtensions.SetAccessControl(dir, empty)
        try {
            Assert.Equal(LaunchDirectoryStatus.Valid, LaunchDirectory.Check(data))
        } finally {
            FileSystemAclExtensions.SetAccessControl(dir, original)
        }
    }

    @OsFact(TestOs.Windows, "Inspects an unsupported Windows ACE type.")
    public func WindowsLaunchSecurityRejectsUnknownAce() {
        if !OperatingSystem.IsWindows() { return }
        using let user = WindowsIdentity.GetCurrent()
        let dacl = RawAcl(2, 1)
        dacl.InsertAce(0, CustomAce(AceType(255), AceFlags.InheritOnly, nil))
        let descriptor = RawSecurityDescriptor(ControlFlags.DiscretionaryAclPresent, user.User, nil, nil, dacl)
        Assert.False(LaunchDirectory.WindowsOwnedAndPrivate(descriptor, user.User))
    }

    @SkippableFact
    public func WindowsLaunchSecurityDoesNotFollowFinalDirectorySymlink() {
        Skip.IfNot(OperatingSystem.IsWindows(), TestOsFilter.ValidateAndFormatSkipReason(TestOs.Windows, "Uses Windows directory symlinks."))
        using let temp = TestTempDirectory("wrapper-directory")
        let data = PrivateDataDirectory(temp)
        let link = temp.ChildPath("link")
        try {
            let _ = Directory.CreateSymbolicLink(link, data)
        } catch (e IOException) when (e.HResult & 0xFFFF) == 1314 {
            Skip.If(true, "Creating Windows symlinks requires symlink privilege or Developer Mode.")
        } catch (UnauthorizedAccessException) {
            Skip.If(true, "Access denied when creating the Windows directory symlink fixture.")
        }
        Assert.Equal(LaunchDirectoryStatus.Valid, LaunchDirectory.Check(data))
        Assert.Equal(LaunchDirectoryStatus.Unsafe, LaunchDirectory.Check(link + "\\"))
    }

    @Fact
    public func TransportConflictOrderIsIndependentOfScanOrder() {
        let stdio = WrapperTransport.Stdio
        let port = WrapperTransport.Port
        let host = WrapperTransport.Host
        let socket = WrapperTransport.Socket
        let ws = WrapperTransport.WebSocket
        let acp = WrapperTransport.Acp
        let framing = WrapperTransport.Framing
        let daemon = WrapperTransport.Daemon
        let rows = [](WrapperTransport, string, string){
            (stdio | port | socket, "S01-005", "--stdio cannot be combined with --port"),
            (socket | stdio | host | daemon, "S01-033", "--socket cannot be combined with --stdio or --port"),
            (host | acp | framing, "S01-006", "--host requires --port or --ws-port"),
            (host | ws | acp | framing, "S01-048", "--acp cannot be combined with --port or --host"),
            (ws | acp | framing | daemon, "S01-050", "--ws-port cannot be combined with --stdio, --port, --socket, --acp, --daemon or --framing"),
            (acp | framing | daemon, "S01-057", "--framing cannot be combined with --acp or --ws-port"),
            (daemon | stdio, "S01-058", "--daemon cannot be combined with --stdio, --port, --ws-port or --acp")
        }
        for (flags, id, text) in rows {
            let actual = WrapperArguments.FindTransportConflict(flags)
            Assert.Equal(id, actual)
            using let stderr = StringWriter()
            Assert.Equal(1, WrapperDiagnostic(actual!!).Report(stderr))
            Assert.Equal("galaxy-runtime: $text" + Environment.NewLine, stderr.ToString())
        }
        Assert.Null(WrapperArguments.FindTransportConflict(stdio | framing))
    }

    @Fact
    public func AcceptsStdioSdkArgvGolden() {
        using let temp = TestTempDirectory("wrapper-stdio-sdk")
        let data = PrivateDataDirectory(temp)
        let first = Directory.CreateDirectory(temp.ChildPath("first config")).FullName
        let second = Directory.CreateDirectory(temp.ChildPath("second config")).FullName
        let (plan, diagnostic, configuration) = WrapperArguments.ParseWithConfiguration([]string{"--offline", "--stdio", "--framing", "ndjson",
            "--data-dir", data, "--config-source", first, "--config-source", second, "--secret-store", "memory",
            "--proxy-mode", "environment", "--log-level", "warning", "--session-idle-timeout", "17"})
        Assert.Null(diagnostic)
        Assert.Equal(FramingKind.Ndjson, plan!!.Framing)
        let config = configuration!!
        Assert.True(config.Offline)
        Assert.Equal(data, config.DataDirectory)
        Assert.Equal[string]([]string{first, second}, config.ConfigSources)
        Assert.Equal(SecretStoreKind.Memory, config.SecretStore)
        Assert.Equal(ProxyMode.Environment, config.ProxyMode)
        Assert.Equal(RuntimeLogLevel.Warn, config.LogLevel)

        let (overridden, overrideError) = WrapperArguments.Parse([]string{"--framing", "ndjson", "--stdio",
            "--framing", "content-length", "--data-dir", data, "--secret-store", "memory"})
        Assert.Null(overrideError)
        Assert.Equal(FramingKind.ContentLength, overridden!!.Framing)
    }

    @Theory
    @InlineData("--session-idle-timeout=90", 90, nil)
    @InlineData("--session-idle-timeout=0", 0, nil)
    @InlineData("--session-idle-timeout=garbage", 0, "garbage")
    @InlineData("--session-idle-timeout=-5", 0, "-5")
    @InlineData("--session-idle-timeout=1.5", 0, "1.5")
    @InlineData("--session-idle-timeout=99999999999", 0, "99999999999")
    public func SessionIdleTimeoutTakesWholeSecondsAndIgnoresOtherValues(argument string, seconds int32, ignored string?) {
        using let temp = TestTempDirectory("wrapper-idle")
        let data = PrivateDataDirectory(temp)
        let (_, failed, configuration) = WrapperArguments.ParseWithConfiguration([]string{"--stdio", "--data-dir", data, argument})
        Assert.Null(failed)
        let config = configuration!!
        Assert.Equal(if seconds == 0 { default(TimeSpan?) } else { TimeSpan.FromSeconds(double(seconds)) }, config.SessionIdleTimeout)
        Assert.Equal(ignored, config.IgnoredSessionIdleTimeout)
    }

    @Fact
    public func SessionIdleTimeoutAcceptsASeparateValueAndKeepsTheLastValidOne() {
        using let temp = TestTempDirectory("wrapper-idle")
        let data = PrivateDataDirectory(temp)
        let (_, failed, configuration) = WrapperArguments.ParseWithConfiguration([]string{"--stdio",
            "--session-idle-timeout", "45", "--data-dir", data, "--session-idle-timeout=nope"})
        Assert.Null(failed)
        Assert.Equal[TimeSpan?](TimeSpan.FromSeconds(45.0), configuration!!.SessionIdleTimeout)
        Assert.Equal("nope", configuration!!.IgnoredSessionIdleTimeout)
        let (_, missing, _) = WrapperArguments.ParseWithConfiguration([]string{"--stdio", "--data-dir", data, "--session-idle-timeout"})
        Assert.Equal("S01-003", missing!!.Id)
    }

    @Fact
    public func ValueSpellingsPreserveOrderedLaunchConfiguration() {
        using let temp = TestTempDirectory("wrapper-argv")
        let data = PrivateDataDirectory(temp)
        let other = Directory.CreateDirectory(temp.ChildPath("config")).FullName
        let (first, failed, configuration) = WrapperArguments.ParseWithConfiguration([]string{"--stdio", "--framing", "ndjson", "-C", ".", "--data-dir", data,
            "--config-source", other, "--log-level=debug", "--config-source=" + data, "--log-dir=", "--offline",
            "--offline-allow-host", "[::1]:443", "--offline-allow-host", "::1", "--offline-allow-host", "münich.example:443",
            "--session-idle-timeout=garbage"})
        Assert.Null(failed)
        let plan = first!!
        Assert.Equal(FramingKind.Ndjson, plan.Framing)
        Assert.Equal(".", plan.WorkingDirectory)
        Assert.Null(plan.Schema)
        let config = configuration!!
        Assert.True(config.Offline)
        Assert.Equal[string]([]string{other, data}, config.ConfigSources)
        Assert.Equal[string]([]string{"[::1]:443", "::1", "xn--mnich-kva.example:443"}, config.OfflineAllowedHosts)
        Assert.Null(config.LogDirectory)

        for level in []string{"none", "error", "warn", "info", "debug", "trace", "off", "silent", "warning", "verbose", "all"} {
            let (split, splitError, splitConfig) = WrapperArguments.ParseWithConfiguration([]string{"--data-dir", data, "--log-level", level})
            let (joined, joinedError, joinedConfig) = WrapperArguments.ParseWithConfiguration([]string{"--data-dir=" + data, "--log-level=" + level})
            Assert.Null(splitError)
            Assert.Null(joinedError)
            Assert.Equal(joined, split)
            Assert.Equal(joinedConfig!!.LogLevel, splitConfig!!.LogLevel)
        }
        for schema in []string{"api", "session-events", "lifecycle-diagnostics", "bundle"} {
            let (schemaPlan, schemaError) = WrapperArguments.Parse([]string{"--print-schema=" + schema})
            Assert.Null(schemaError)
            Assert.Equal(schema, schemaPlan!!.Schema)
        }
    }

    @Fact
    public async func NormalBuildRejectsClockHookBeforeServingStdio() Task {
        using let temp = TestTempDirectory("wrapper-clock-disabled")
        let run = ChildProcessOptions(RepoPaths.ResolveDotnetPath())
        run.Arguments.Add(typeof(WrapperCommand).Assembly.Location)
        run.Arguments.Add("--data-dir")
        run.Arguments.Add(PrivateDataDirectory(temp))
        run.EnvironmentVariables[RuntimeClock.HookEnvironmentVariable] = ""
        let ordinary = await ChildProcessRunner.RunAsync(run).WaitAsync(TestLiveness.Watchdog)
        Assert.Equal(0, ordinary.ExitCode)
        Assert.Empty(ordinary.StderrUtf8)

        run.EnvironmentVariables[RuntimeClock.HookEnvironmentVariable] = "127.0.0.1:1;unsupported"
        let rejected = await ChildProcessRunner.RunAsync(run).WaitAsync(TestLiveness.Watchdog)
        Assert.NotEqual(0, rejected.ExitCode)
        Assert.Empty(rejected.StdoutBytes)
        Assert.Contains("NotSupportedException", rejected.StderrUtf8, StringComparison.Ordinal)
        Assert.Contains(RuntimeClock.HookEnvironmentVariable, rejected.StderrUtf8, StringComparison.Ordinal)
    }

    @Fact
    public async func TestBuildAdvancesClockAndFiresNamedFaultWhileNormalBuildOmitsHooks() Task {
        Assert.Null(typeof(WrapperCommand).Assembly.GetType("Galaxy.Runtime.Host.WrapperTestHooks"))
        Assert.Null(typeof(RuntimeClock).Assembly.GetType("Galaxy.Base.Time.TestClockHookClient"))
        Assert.False(RuntimeClock.IsTestHookCompiledIn)
        let flag = "--test-wrapper-fault=log-level"
        AssertError("S01-002", []string{flag}, "unsupported argument '$flag'")

        let clock = ManualTimeProvider(DateTimeOffset.UnixEpoch)
        let run = ChildProcessOptions(RepoPaths.ResolveDotnetPath())
        run.Arguments.Add(ClockHookTests.FixtureDll("galaxy-runtime"))
        run.Arguments.Add(flag)
        run.EnableClockHook = true
        run.TimeProvider = clock
        await using let child = ChildProcessRunner.Start(run)
        let ready = child.ClockServer!!.WaitForClientConnectedAsync()
        let exited = child.WaitForExitAsync()
        try {
            let result = await AdvanceAfterReady(ready, exited, clock).WaitAsync(TestLiveness.Watchdog)
            Assert.Equal(1, result.ExitCode)
            Assert.Empty(result.StdoutBytes)
            Assert.Equal("galaxy-runtime: invalid --log-level 'injected\\nlog-level at virtual second 1'; expected none, error, warn, info, debug or trace" +
                Environment.NewLine, result.StderrUtf8)
        } catch (TimeoutException) {
            throw TimeoutException("Wrapper clock test watchdog expired (READY=${ready.IsCompletedSuccessfully}, root exited=${child.HasRootExited}, CPUs=${Environment.ProcessorCount}).")
        }
    }

    private async func AdvanceAfterReady(ready Task[bool], exited Task[ChildProcessResult], clock ManualTimeProvider) Task[ChildProcessResult] {
        let _ = await Task.WhenAny(ready, exited)
        if exited.IsCompleted {
            let early = await exited
            Assert.Fail("Wrapper exited before the clock advanced: ${early.StderrUtf8}")
        }
        Assert.True(await ready, "The clock server closed before the child reported READY.")
        await TestLiveness.RunDedicated(() -> clock.Advance(TimeSpan.FromSeconds(1)))
        return await exited
    }

    private func AssertError(id string, args []string, expected string) {
        let (parsed, diagnostic) = WrapperArguments.Parse(args)
        Assert.Null(parsed)
        Assert.Equal(id, diagnostic!!.Id)
        using let stdout = StringWriter()
        using let stderr = StringWriter()
        Assert.Equal(1, WrapperCommand.Run(args, stdout, stderr))
        Assert.Empty(stdout.ToString())
        Assert.Equal("galaxy-runtime: $expected" + Environment.NewLine, stderr.ToString())
    }

    private func WrapperDll() string -> typeof(WrapperCommand).Assembly.Location

    shared {
        internal func PrivateDataDirectory(temp TestTempDirectory) string -> PrivateDataDirectory(temp.ChildPath("data"))

        internal func PrivateDataDirectory(path string) string {
            let dir = Directory.CreateDirectory(path)
            if OperatingSystem.IsWindows() {
                using let user = WindowsIdentity.GetCurrent()
                let security = DirectorySecurity()
                security.SetOwner(user.User!!)
                security.SetAccessRuleProtection(true, false)
                for principal in []SecurityIdentifier{user.User!!, SecurityIdentifier(WellKnownSidType.LocalSystemSid, nil),
                    SecurityIdentifier(WellKnownSidType.BuiltinAdministratorsSid, nil)} {
                    security.AddAccessRule(FileSystemAccessRule(principal, FileSystemRights.FullControl,
                        InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit, PropagationFlags.None, AccessControlType.Allow))
                }
                FileSystemAclExtensions.SetAccessControl(dir, security)
            } else {
                File.SetUnixFileMode(dir.FullName, UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute)
            }
            return dir.FullName
        }
    }
}
