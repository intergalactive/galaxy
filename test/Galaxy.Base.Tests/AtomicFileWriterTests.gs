package Galaxy.Base.Tests

import Galaxy.Base.IO
import Galaxy.Testing.Common
import System
import System.Collections.Generic
import System.IO
import System.Linq
import System.Runtime.InteropServices
import System.Security.AccessControl
import System.Security.Principal
import System.Text
import Xunit

public class AtomicFileWriterTests {
    @Theory
    @InlineData(false)
    @InlineData(true)
    public func ReplacesEntireFileWithoutLeavingTemp(durable bool) {
        using let dir = TestTempDirectory("atomic-replace")
        let path = dir.ChildPath("entry")
        File.WriteAllText(path, "old content is longer")
        let bytes = []uint8{0, 255, 17}

        AtomicFileWriter.Write(path, ReadOnlyMemory[uint8](bytes), durable)

        Assert.Equal[uint8](bytes, File.ReadAllBytes(path))
        Assert.Equal(path, Assert.Single(Directory.GetFileSystemEntries(dir.Path)))
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public func WriteOrFlushFailureLeavesDestinationUnchangedAndDeletesTemp(failFlush bool) {
        using let dir = TestTempDirectory("atomic-failure")
        let path = dir.ChildPath("entry")
        File.WriteAllText(path, "keep me")
        let failure = IOException("injected write or flush failure")
        var staging = ""
        var flushCalled = false

        let actual = Assert.Throws[IOException](() -> AtomicFileWriter.WriteCore(path, true, stream -> {
            staging = Assert.Single(Directory.GetFiles(dir.Path).Where(entry -> entry != path))
            stream.WriteByte(42)
            Assert.Contains(Directory.GetFiles(dir.Path), entry -> Path.GetFileName(entry) == Path.GetFileName(staging))
            Assert.NotEqual(path, staging)
            Assert.Equal("keep me", File.ReadAllText(path))
            if !failFlush { throw failure }
        }, (_, durable) -> {
            flushCalled = true
            Assert.True(durable)
            throw failure
        }, _ -> Assert.Fail("Write and flush failures must not retry.")))

        Assert.Same(failure, actual)
        Assert.Equal(failFlush, flushCalled)
        Assert.Equal("keep me", File.ReadAllText(path))
        Assert.False(File.Exists(staging))
        Assert.Equal(path, Assert.Single(Directory.GetFileSystemEntries(dir.Path)))
    }

    @OsFact(TestOs.Unix, "Uses Unix file modes and an ordinary relative symbolic link.")
    public func UnixLinkRemainsAndExistingReferentKeepsItsMode() {
        using let dir = TestTempDirectory("atomic-link")
        let referentDir = dir.ChildPath("target")
        let _ = Directory.CreateDirectory(referentDir)
        let path = Path.Combine(referentDir, "data")
        let relative = Path.Combine("target", "data")
        let link = dir.ChildPath("link")
        AtomicFileWriter.Write(path, ReadOnlyMemory[uint8](Encoding.UTF8.GetBytes("before")))
        let privateMode = UnixFileMode.UserRead | UnixFileMode.UserWrite
        Assert.Equal(privateMode, File.GetUnixFileMode(path))
        let originalMode = privateMode | UnixFileMode.GroupRead
        File.SetUnixFileMode(path, originalMode)
        let _ = File.CreateSymbolicLink(link, relative)

        AtomicFileWriter.WriteCore(link, true, stream -> {
            Assert.Contains(Directory.GetFiles(referentDir), entry -> Path.GetFileName(entry) == Path.GetFileName(stream.Name))
            Assert.NotEqual(path, stream.Name)
            Assert.Equal(originalMode, File.GetUnixFileMode(stream.Name))
            stream.Write(Encoding.UTF8.GetBytes("after").AsSpan())
        }, (stream, durable) -> stream.Flush(durable), _ -> Assert.Fail("Unexpected retry."))

        Assert.Equal(relative, FileInfo(link).LinkTarget)
        Assert.Equal("after", File.ReadAllText(path))
        Assert.Equal(originalMode, File.GetUnixFileMode(path))
        Assert.Equal(path, Assert.Single(Directory.GetFileSystemEntries(referentDir)))
    }

    @OsTheory(TestOs.Unix, "Uses a relative path containing a directory symbolic link.")
    @InlineData(false)
    @InlineData(true)
    public func ResolvesParentAfterDirectorySymlinkInFilesystemOrder(throughLink bool) {
        using let dir = TestTempDirectory("atomic-link-parent")
        let nested = dir.ChildPath("nested")
        let _ = Directory.CreateDirectory(Path.Combine(nested, "child"))
        let hop = dir.ChildPath("hop")
        let _ = Directory.CreateSymbolicLink(hop, Path.Combine("nested", "child"))
        let actual = Path.Combine(nested, "data")
        let lexical = dir.ChildPath("data")
        File.WriteAllText(actual, "before")
        File.WriteAllText(lexical, "unrelated")
        let relative = Path.Combine("hop", "..", "data")
        let link = dir.ChildPath("link")
        if throughLink {
            let _ = File.CreateSymbolicLink(link, relative)
        }

        AtomicFileWriter.Write(if throughLink { link } else { Path.Combine(dir.Path, relative) },
            ReadOnlyMemory[uint8](Encoding.UTF8.GetBytes("after")))

        Assert.Equal("after", File.ReadAllText(actual))
        Assert.Equal("unrelated", File.ReadAllText(lexical))
        if throughLink { Assert.Equal(relative, FileInfo(link).LinkTarget) }
    }

    @OsFact(TestOs.Unix, "Preserves an existing Unix file mode without publishing staged bytes.")
    public func DirectTargetKeepsExistingMode() {
        using let dir = TestTempDirectory("atomic-mode")
        let path = dir.ChildPath("entry")
        File.WriteAllText(path, "old")
        let mode = UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.GroupRead
        File.SetUnixFileMode(path, mode | UnixFileMode.SetGroup)

        AtomicFileWriter.Write(path, ReadOnlyMemory[uint8]([]uint8{42}))

        Assert.Equal[uint8]([]uint8{42}, File.ReadAllBytes(path))
        Assert.Equal(mode, File.GetUnixFileMode(path))
    }

    @OsFact(TestOs.Unix, "Uses a distinct supplementary group when available to this process.")
    public func ReplacesExistingFileWithItsGroup() {
        using let dir = TestTempDirectory("atomic-group")
        let path = dir.ChildPath("entry")
        File.WriteAllText(path, "old")
        let inheritedGroup = UnixFilePermissions.Read(path).Group
        let group = OtherProcessGroup(inheritedGroup) ?? inheritedGroup
        {
            using let handle = File.OpenHandle(path, FileMode.Open, FileAccess.Write)
            UnixFilePermissions.SetGroup(handle, group)
        }
        let targetGroup = UnixFilePermissions.Read(path).Group
        Assert.Equal(group, targetGroup)

        AtomicFileWriter.WriteCore(path, false, stream -> {
            Assert.Equal(group, UnixFilePermissions.Read(stream.SafeFileHandle).Group)
            stream.WriteByte(42)
        }, (stream, durable) -> stream.Flush(durable), _ -> Assert.Fail("Unexpected retry."))

        let publishedGroup = UnixFilePermissions.Read(path).Group
        Assert.Equal(group, publishedGroup)
        Assert.Equal[uint8]([]uint8{42}, File.ReadAllBytes(path))
    }

    @OsFact(TestOs.Unix, "Injects a Unix ownership update failure before replacement.")
    public func GroupPreservationFailureLeavesDestinationUnchangedAndDeletesTemp() {
        using let dir = TestTempDirectory("atomic-group-failure")
        let path = dir.ChildPath("entry")
        File.WriteAllText(path, "old")
        let originalGroup = UnixFilePermissions.Read(path).Group
        let expected = IOException("injected group update failure")

        let actual = Assert.Throws[IOException](() -> AtomicFileWriter.WriteCore(path, false,
            _ -> Assert.Fail("Payload must not be written."), (_, _) -> Assert.Fail("Group update failed."),
            _ -> Assert.Fail("Group update must not retry."), (_, group) -> {
                Assert.Equal(originalGroup, group)
                throw expected
            }))

        Assert.Same(expected, actual)
        Assert.Equal("old", File.ReadAllText(path))
        Assert.Equal(path, Assert.Single(Directory.GetFileSystemEntries(dir.Path)))
    }

    @OsFact(TestOs.Unix, "Simulates staged metadata changing unexpectedly during the write.")
    public func StagedModeMismatchLeavesDestinationUnchangedAndDeletesTemp() {
        using let dir = TestTempDirectory("atomic-mode-mismatch")
        let path = dir.ChildPath("entry")
        File.WriteAllText(path, "old")
        let ordinary = UnixFileMode.UserRead | UnixFileMode.UserWrite
        let intended = ordinary | UnixFileMode.GroupRead
        File.SetUnixFileMode(path, intended)
        Assert.Equal(intended, File.GetUnixFileMode(path))

        let failure = Assert.Throws[IOException](() -> AtomicFileWriter.WriteCore(path, false,
            stream -> stream.WriteByte(42), (stream, durable) -> {
                stream.Flush(durable)
                File.SetUnixFileMode(stream.SafeFileHandle, ordinary)
            }, _ -> Assert.Fail("Metadata mismatch must not retry.")))

        Assert.Contains("does not have the intended owner, group, or mode", failure.Message)
        Assert.Equal("old", File.ReadAllText(path))
        Assert.Equal(intended, File.GetUnixFileMode(path))
        Assert.Equal(path, Assert.Single(Directory.GetFileSystemEntries(dir.Path)))
    }

    @OsFact(TestOs.Unix, "Requires root to create a differently owned fixture.")
    public func ForeignOwnerFailsBeforeStaging() {
        if UnixFilePermissions.EffectiveUser() != 0 { return }
        using let dir = TestTempDirectory("atomic-other-owner")
        let path = dir.ChildPath("entry")
        File.WriteAllText(path, "old")
        let nativePath = Marshal.StringToCoTaskMemUTF8(path)
        try {
            if TestUnixGroups.ChangeOwner(nativePath, 65534, UInt32.MaxValue) != 0 { return }
        } finally {
            Marshal.FreeCoTaskMem(nativePath)
        }

        let failure = Assert.Throws[IOException](() -> AtomicFileWriter.WriteCore(path, false,
            _ -> Assert.Fail("Payload must not be written."), (_, _) -> Assert.Fail("No file staged."),
            _ -> Assert.Fail("Unexpected retry.")))

        Assert.Contains("owner differs", failure.Message)
        Assert.Equal(uint32(65534), UnixFilePermissions.Read(path).User)
        Assert.Equal("old", File.ReadAllText(path))
        Assert.Equal(path, Assert.Single(Directory.GetFileSystemEntries(dir.Path)))
    }

    @OsFact(TestOs.Unix, "Exercises a 255-byte ASCII filename on Unix.")
    public func ReplacesFileWithMaximumLengthBasename() {
        using let dir = TestTempDirectory("atomic-long-name")
        let path = dir.ChildPath(String('a', 255))
        File.WriteAllText(path, "old")

        AtomicFileWriter.Write(path, ReadOnlyMemory[uint8]([]uint8{42}))

        Assert.Equal[uint8]([]uint8{42}, File.ReadAllBytes(path))
        Assert.Equal(path, Assert.Single(Directory.GetFileSystemEntries(dir.Path)))
    }

    @OsFact(TestOs.Unix, "Unprivileged symbolic links are available on Unix.")
    public func MissingLinkReferentFailsClosedWithoutCreatingFiles() {
        using let dir = TestTempDirectory("atomic-dangling")
        let realParent = dir.ChildPath("parent")
        let alias = dir.ChildPath("alias")
        let _ = Directory.CreateDirectory(realParent)
        let _ = Directory.CreateSymbolicLink(alias, "parent")
        let link = Path.Combine(realParent, "link")
        let callerPath = Path.Combine(alias, "link")
        let _ = File.CreateSymbolicLink(link, "missing")

        let failure = Assert.Throws[FileNotFoundException](() -> AtomicFileWriter.WriteCore(callerPath, false,
            _ -> Assert.Fail("No file staged."), (_, _) -> Assert.Fail("No file staged."),
            _ -> Assert.Fail("Unexpected retry.")))

        Assert.Contains(callerPath, failure.Message)
        let missing = Path.Combine(realParent, "missing")
        Assert.Contains("/parent/missing' does not exist", failure.Message)
        Assert.Equal(callerPath, failure.FileName)
        Assert.Equal("missing", FileInfo(link).LinkTarget)
        Assert.False(File.Exists(missing))
        let _ = Assert.Throws[FileNotFoundException](() -> File.ReadAllText(link))
        Assert.Equal(link, Assert.Single(Directory.GetFileSystemEntries(realParent)))
    }

    @Fact
    public func WindowsRetryDelaysGrowAndStopAfterThreeRetries() {
        let failures = []Exception{
            UnauthorizedAccessException("access denied"),
            IOException("sharing violation", -2147024864),
            IOException("lock violation", -2147024863),
            IOException("final sharing violation", -2147024864)
        }
        let delays = List[double]()
        var attempts = 0

        let failure = Assert.Throws[IOException](() -> AtomicFileWriter.ReplaceWithRetry(true, () -> {
            let next = failures[attempts]
            attempts++
            throw next
        }, delay -> delays.Add(delay.TotalMilliseconds)))

        Assert.Same(failures[3], failure)
        Assert.Equal(4, attempts)
        Assert.Equal[double]([]double{50, 100, 150}, delays)
    }

    @Theory
    @InlineData(true, -2147024894)
    @InlineData(false, -2147024864)
    public func OtherErrorsAndNonWindowsDoNotRetry(windows bool, hresult int32) {
        let failure = IOException("non-retryable replace", hresult)
        let actual = Assert.Throws[IOException](() -> AtomicFileWriter.ReplaceWithRetry(windows,
            () -> { throw failure }, _ -> Assert.Fail("Unexpected retry.")))
        Assert.Same(failure, actual)
    }

    @OsFact(TestOs.Windows, "Windows enforces sharing when the open handle disallows deletion.")
    public func WindowsReplaceSucceedsWhenSharingHandleIsReleasedOnRetry() {
        using let dir = TestTempDirectory("atomic-sharing")
        let path = dir.ChildPath("entry")
        File.WriteAllText(path, "old")
        using let reader = FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite)
        var delays = 0

        AtomicFileWriter.WriteCore(path, false, stream -> stream.WriteByte(42),
            (stream, durable) -> stream.Flush(durable), delay -> {
                Assert.Equal(TimeSpan.FromMilliseconds(50), delay)
                delays++
                reader.Dispose()
            })

        Assert.Equal(1, delays)
        Assert.Equal[uint8]([]uint8{42}, File.ReadAllBytes(path))
        Assert.Equal(path, Assert.Single(Directory.GetFileSystemEntries(dir.Path)))
    }

    @OsFact(TestOs.Windows, "Windows enforces sharing when the open handle disallows deletion.")
    public func WindowsExhaustedSharingRetriesLeaveOriginalAndRemoveStagingFile() {
        using let dir = TestTempDirectory("atomic-sharing-failure")
        let path = dir.ChildPath("entry")
        File.WriteAllText(path, "old")
        using let reader = FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite)
        let delays = List[double]()

        let _ = Assert.ThrowsAny[Exception](() -> AtomicFileWriter.WriteCore(path, false,
            stream -> stream.WriteByte(42), (stream, durable) -> stream.Flush(durable),
            delay -> delays.Add(delay.TotalMilliseconds)))

        Assert.Equal[double]([]double{50, 100, 150}, delays)
        Assert.Equal("old", File.ReadAllText(path))
        Assert.Equal(path, Assert.Single(Directory.GetFileSystemEntries(dir.Path)))
    }

    @OsFact(TestOs.Windows, "Verifies the filename passed to the Win32 rename operation without relying on volume support for lone surrogates.")
    public func WindowsRenameBufferRetainsUnpairedSurrogates() {
        let target = String([]char{'C', ':', '\\', Convert.ToChar(0xD800), 'x', Convert.ToChar(0xDC00)})
        let (info, size) = WindowsAtomicFile.AllocateRenameInfo(target)
        try {
            let lengthOffset = 2 * IntPtr.Size
            let nameOffset = lengthOffset + 4
            let actual = [target.Length]char
            Assert.Equal(target.Length * 2, Marshal.ReadInt32(info, lengthOffset))
            Assert.Equal(uint32(nameOffset + (target.Length + 1) * 2), size)
            Marshal.Copy(IntPtr.Add(info, nameOffset), actual, 0, actual.Length)
            Assert.Equal[char](target.ToCharArray(), actual)
            Assert.Equal(int16(0), Marshal.ReadInt16(info, nameOffset + target.Length * 2))
        } finally {
            Marshal.FreeHGlobal(info)
        }
    }

    @OsTheory(TestOs.Windows, "Windows supports discretionary access control lists on the test volume.")
    @InlineData(false, false)
    @InlineData(true, false)
    @InlineData(false, true)
    public func WindowsStageHasTargetDaclAtFirstWrite(failFlush bool, inherit bool) {
        using let dir = TestTempDirectory("atomic-dacl")
        let path = dir.ChildPath("entry")
        using let identity = WindowsIdentity.GetCurrent()
        let user = identity.User!!
        let reader = SecurityIdentifier(WellKnownSidType.BuiltinUsersSid, nil)
        if inherit {
            let parent = DirectoryInfo(dir.Path)
            let parentAccess = FileSystemAclExtensions.GetAccessControl(parent, AccessControlSections.Access)
            parentAccess.AddAccessRule(FileSystemAccessRule(reader, FileSystemRights.Read,
                InheritanceFlags.ObjectInherit, PropagationFlags.None, AccessControlType.Allow))
            FileSystemAclExtensions.SetAccessControl(parent, parentAccess)
        }
        File.WriteAllText(path, "old")
        let info = FileInfo(path)
        let access = FileSystemAclExtensions.GetAccessControl(info, AccessControlSections.Access)
        if !inherit { access.SetAccessRuleProtection(true, false) }
        access.AddAccessRule(FileSystemAccessRule(user, FileSystemRights.FullControl, AccessControlType.Allow))
        access.AddAccessRule(FileSystemAccessRule(reader, FileSystemRights.Read, AccessControlType.Allow))
        FileSystemAclExtensions.SetAccessControl(info, access)
        let expected = FileSystemAclExtensions.GetAccessControl(info, AccessControlSections.Access)
            .GetSecurityDescriptorSddlForm(AccessControlSections.Access)
        Assert.Equal(!inherit, FileSystemAclExtensions.GetAccessControl(info, AccessControlSections.Access).AreAccessRulesProtected)
        if inherit { Assert.Contains("ID;", expected) }

        let failure = IOException("injected flush failure after applying the target ACL")
        let run = () -> AtomicFileWriter.WriteCore(path, false, stream -> {
            let stage = FileSystemAclExtensions.GetAccessControl(stream)
            Assert.Equal(expected, stage.GetSecurityDescriptorSddlForm(AccessControlSections.Access))
            stream.WriteByte(42)
        }, (stream, durable) -> {
            let stage = FileSystemAclExtensions.GetAccessControl(stream)
            Assert.Equal(expected, stage.GetSecurityDescriptorSddlForm(AccessControlSections.Access))
            if failFlush { throw failure }
            stream.Flush(durable)
        }, _ -> Assert.Fail("Unexpected retry."))

        if failFlush {
            Assert.Same(failure, Assert.Throws[IOException](run))
            Assert.Equal("old", File.ReadAllText(path))
        } else {
            run()
            Assert.Equal[uint8]([]uint8{42}, File.ReadAllBytes(path))
        }
        let actual = FileSystemAclExtensions.GetAccessControl(FileInfo(path), AccessControlSections.Access)
        Assert.Equal(expected, actual.GetSecurityDescriptorSddlForm(AccessControlSections.Access))
        Assert.Equal(path, Assert.Single(Directory.GetFileSystemEntries(dir.Path)))
    }

    private func OtherProcessGroup(group uint32) uint32? {
        let size = TestUnixGroups.GetGroups(0, IntPtr.Zero)
        if size <= 0 { return nil }
        let groups = Marshal.AllocHGlobal(size * 4)
        try {
            let count = TestUnixGroups.GetGroups(size, groups)
            var i = 0
            while i < count {
                let candidate = uint32(Marshal.ReadInt32(groups, i * 4))
                if candidate != group { return candidate }
                i++
            }
            return nil
        } finally {
            Marshal.FreeHGlobal(groups)
        }
    }

}

internal shared class TestUnixGroups {
    @DllImport("System.Native", EntryPoint: "SystemNative_GetGroups", SetLastError: true)
    internal func GetGroups(size int32, groups nint) int32;

    internal func ChangeOwner(path nint, user uint32, group uint32) int32 ->
        if OperatingSystem.IsMacOS() { DarwinChown(path, user, group) } else { LinuxChown(path, user, group) }

    @DllImport("libc", EntryPoint: "chown", SetLastError: true)
    private func LinuxChown(path nint, user uint32, group uint32) int32;

    @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "chown", SetLastError: true)
    private func DarwinChown(path nint, user uint32, group uint32) int32;
}
