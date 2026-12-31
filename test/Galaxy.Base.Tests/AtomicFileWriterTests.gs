package Galaxy.Base.Tests

import Galaxy.Base.IO
import Galaxy.Testing.Common
import Microsoft.Win32.SafeHandles
import System
import System.Collections.Generic
import System.Diagnostics
import System.IO
import System.Linq
import System.Runtime.InteropServices
import System.Security.AccessControl
import System.Security.Principal
import System.Text
import System.Threading
import System.Threading.Tasks
import Xunit

public class AtomicFileWriterTests {
    @SkippableFact
    public func StartupTempDirectoryRepairsModeWithoutProcfs() {
        Skip.IfNot(TestOsFilter.IsCurrentOsIncluded(TestOs.Linux), TestOsFilter.ValidateAndFormatSkipReason(
            TestOs.Linux, "Requires Linux O_PATH and fchmodat2."))
        using let dir = TestTempDirectory("startup-no-procfs")
        let parentPath = WrapperArgumentTests.PrivateDataDirectory(dir)
        let childPath = Path.Combine(parentPath, "temp")
        let _ = Directory.CreateDirectory(childPath, PrivateDirectoryMode)
        File.SetUnixFileMode(childPath, UnixFileMode.None)
        try {
            using let parent = UnixFilePermissions.OpenLinuxPathDirectory(parentPath)
            using let child = UnixFilePermissions.OpenLinuxPathDirectoryAt(parent, "temp")
            StartupTempDirectory.RestoreLinuxOwnerMode(child, (_, error) -> {
                Skip.If(error is 38 or 22 or 1 or 95, "fchmodat2 with AT_EMPTY_PATH is unavailable on this host.")
                Assert.Fail("Procfs is unavailable in this test; fchmodat2 failed (errno $error).")
            })
            Assert.Equal(PrivateDirectoryMode, UnixFilePermissions.Read(child).PermissionBits)
        } finally {
            File.SetUnixFileMode(childPath, PrivateDirectoryMode)
        }
    }

    @SkippableFact
    public func StartupTempDirectoryFallsBackToProcfsAndReportsBothFailures() {
        Skip.IfNot(TestOsFilter.IsCurrentOsIncluded(TestOs.Linux), TestOsFilter.ValidateAndFormatSkipReason(
            TestOs.Linux, "Uses a Linux procfs descriptor link."))
        using let dir = TestTempDirectory("startup-procfs-fallback")
        let path = dir.ChildPath("temp")
        let _ = Directory.CreateDirectory(path, PrivateDirectoryMode)
        File.SetUnixFileMode(path, UnixFileMode.None)
        try {
            using let pinned = UnixFilePermissions.OpenLinuxPathDirectory(path)
            let unavailable = FileNotFoundException("Injected missing procfs.")
            let failure = Assert.Throws[IOException](() -> StartupTempDirectory.RestoreLinuxOwnerMode(pinned,
                (_, _) -> { throw unavailable }, _ -> 38)) // ENOSYS
            Assert.Equal("Cannot restore the temporary directory's owner permissions: fchmodat2 failed (errno 38) and the procfs fallback failed.",
                failure.Message)
            Assert.Same(unavailable, failure.InnerException)
            Assert.Equal(UnixFileMode.None, UnixFilePermissions.Read(pinned).PermissionBits)

            Skip.IfNot(Directory.Exists("/proc/self/fd/${pinned.DangerousGetHandle()}"), "Procfs is unavailable on this host.")
            StartupTempDirectory.RestoreLinuxOwnerMode(pinned, nil, _ -> 38)
            Assert.Equal(PrivateDirectoryMode, UnixFilePermissions.Read(pinned).PermissionBits)
        } finally {
            File.SetUnixFileMode(path, PrivateDirectoryMode)
        }
    }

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
        let _ = Directory.CreateDirectory(referentDir, PrivateDirectoryMode)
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
            Assert.StartsWith(".galaxy-", Path.GetFileName(Assert.Single(Directory.GetFiles(referentDir).Where(entry -> entry != path))))
            Assert.Equal(originalMode, File.GetUnixFileMode(stream.SafeFileHandle))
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
        let _ = Directory.CreateDirectory(nested, PrivateDirectoryMode)
        let _ = Directory.CreateDirectory(Path.Combine(nested, "child"), PrivateDirectoryMode)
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

    @OsTheory(TestOs.Unix, "Unprivileged symbolic links are available on Unix.")
    @InlineData(false, false)
    @InlineData(true, false)
    @InlineData(true, true)
    public func MissingLinkReferentFailsClosedWithoutCreatingFiles(twoHops bool, blockedByFile bool) {
        using let dir = TestTempDirectory("atomic-dangling")
        let realParent = dir.ChildPath("parent")
        let alias = dir.ChildPath("alias")
        let _ = Directory.CreateDirectory(realParent)
        let _ = Directory.CreateSymbolicLink(alias, "parent")
        let link = Path.Combine(realParent, "link")
        let callerPath = Path.Combine(alias, "link")
        let literal = "missing-parent/../missing"
        let first = if twoHops { "middle" } else { literal }
        if blockedByFile { File.WriteAllText(Path.Combine(realParent, "missing-parent"), "unchanged") }
        let _ = File.CreateSymbolicLink(link, first)
        if twoHops { let _ = File.CreateSymbolicLink(Path.Combine(realParent, first), literal) }

        let failure = Assert.Throws[FileNotFoundException](() -> AtomicFileWriter.WriteCore(callerPath, false,
            _ -> Assert.Fail("No file staged."), (_, _) -> Assert.Fail("No file staged."),
            _ -> Assert.Fail("Unexpected retry.")))

        Assert.Contains(callerPath, failure.Message)
        let missing = Path.Combine(realParent, "missing")
        Assert.Contains("'$literal' does not exist", failure.Message)
        Assert.Equal(callerPath, failure.FileName)
        Assert.Equal(first, FileInfo(link).LinkTarget)
        Assert.False(File.Exists(missing))
        if blockedByFile { Assert.Equal("unchanged", File.ReadAllText(Path.Combine(realParent, "missing-parent"))) }
        Assert.Equal((if twoHops { 2 } else { 1 }) + (if blockedByFile { 1 } else { 0 }),
                     Directory.GetFileSystemEntries(realParent).Length)
    }

    @OsTheory(TestOs.Unix, "Reads only metadata from a destination without payload read permission.")
    @InlineData(0)
    @InlineData(0x80)
    public func ReplacesAFileWithoutDataAccessAndKeepsItsMode(mode int32) {
        using let dir = TestTempDirectory("atomic-inaccessible")
        let path = dir.ChildPath("entry")
        File.WriteAllText(path, "old")
        if OperatingSystem.IsMacOS() { DarwinChmod(path, "-N") }
        File.SetUnixFileMode(path, UnixFileMode(mode))

        AtomicFileWriter.Write(path, ReadOnlyMemory[uint8]([]uint8{42}))

        Assert.Equal(UnixFileMode(mode), File.GetUnixFileMode(path))
        File.SetUnixFileMode(path, UnixFileMode.UserRead | UnixFileMode.UserWrite)
        Assert.Equal[uint8]([]uint8{42}, File.ReadAllBytes(path))
        Assert.Equal(path, Assert.Single(Directory.GetFileSystemEntries(dir.Path)))
    }

    @OsFact(TestOs.Unix, "Injects a Unix fstat failure immediately after exclusive staging creation.")
    public func InitialStageStatFailureLeavesOriginalAndRemovesStage() {
        using let dir = TestTempDirectory("atomic-initial-stat")
        let path = dir.ChildPath("entry")
        File.WriteAllText(path, "old")
        let injected = IOException("injected initial staging fstat failure")

        let failure = Assert.Throws[IOException](() -> AtomicFileWriter.WriteCore(path, false,
            _ -> Assert.Fail("Payload must not be written."), (_, _) -> Assert.Fail("Payload must not be flushed."),
            _ -> Assert.Fail("Unexpected retry."), statUnixStage: _ -> {
                Assert.StartsWith(".galaxy-", Path.GetFileName(Assert.Single(Directory.GetFiles(dir.Path).Where(entry -> entry != path))))
                throw injected
            }))

        Assert.Same(injected, failure)
        Assert.Equal("old", File.ReadAllText(path))
        Assert.Equal(path, Assert.Single(Directory.GetFileSystemEntries(dir.Path)))
    }

    @OsFact(TestOs.Unix, "A shared Unix directory without sticky-bit protection permits staging-name substitution.")
    public func DoesNotStageInAnUnprotectedSharedDirectory() {
        using let dir = TestTempDirectory("atomic-shared-directory")
        File.SetUnixFileMode(dir.Path, PrivateDirectoryMode | UnixFileMode.GroupWrite | UnixFileMode.GroupExecute)

        let failure = Assert.Throws[IOException](() -> AtomicFileWriter.WriteCore(dir.ChildPath("entry"), false,
            _ -> Assert.Fail("No file staged."), (_, _) -> Assert.Fail("No file staged."),
            _ -> Assert.Fail("Unexpected retry.")))

        Assert.Contains("does not protect staging entries", failure.Message)
        Assert.Empty(Directory.GetFileSystemEntries(dir.Path))
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public func DoesNotOverwriteAFileThatAppearsDuringStaging(existed bool) {
        using let dir = TestTempDirectory("atomic-concurrent-file")
        let path = dir.ChildPath("entry")
        if existed { File.WriteAllText(path, "old") }
        let incoming = dir.ChildPath("incoming")
        let previous = dir.ChildPath("previous")
        File.WriteAllText(incoming, "concurrent replacement")

        let failure = Assert.Throws[IOException](() -> AtomicFileWriter.WriteCore(path, false, stream -> {
            stream.WriteByte(42)
            if existed { File.Move(path, previous) }
            File.Move(incoming, path)
        }, (stream, durable) -> stream.Flush(durable), _ -> Assert.Fail("Unexpected retry.")))

        Assert.Contains("changed before commit", failure.Message)
        Assert.Equal("concurrent replacement", File.ReadAllText(path))
        if existed { Assert.Equal("old", File.ReadAllText(previous)) }
        Assert.Equal(if existed { 2 } else { 1 }, Directory.GetFileSystemEntries(dir.Path).Length)
    }

    @OsFact(TestOs.Unix, "Uses Unix permission bits.")
    public func DetectsPermissionChangeBeforeReplacing() {
        using let dir = TestTempDirectory("atomic-concurrent-mode")
        let path = dir.ChildPath("entry")
        File.WriteAllText(path, "old")
        let mode = UnixFileMode.UserRead | UnixFileMode.UserWrite
        File.SetUnixFileMode(path, mode)
        let changed = mode | UnixFileMode.GroupRead

        let failure = Assert.Throws[IOException](() -> AtomicFileWriter.WriteCore(path, false, stream -> {
            stream.WriteByte(42)
            File.SetUnixFileMode(path, changed)
        }, (stream, durable) -> stream.Flush(durable), _ -> Assert.Fail("Unexpected retry.")))

        Assert.Contains("changed before commit", failure.Message)
        Assert.Equal("old", File.ReadAllText(path))
        Assert.Equal(changed, File.GetUnixFileMode(path))
        Assert.Equal(path, Assert.Single(Directory.GetFileSystemEntries(dir.Path)))
    }

    @OsTheory(TestOs.Unix, "Exercises a symlink retarget or parent-directory rename using Unix file descriptors.")
    @InlineData(false)
    @InlineData(true)
    public func DetectsNamespaceChangeAndCleansUpInThePinnedDirectory(moveParent bool) {
        using let dir = TestTempDirectory("atomic-concurrent-path")
        let parent = dir.ChildPath("parent")
        let other = dir.ChildPath("other")
        let _ = Directory.CreateDirectory(parent, PrivateDirectoryMode)
        let _ = Directory.CreateDirectory(other, PrivateDirectoryMode)
        File.WriteAllText(Path.Combine(parent, "entry"), "old")
        File.WriteAllText(Path.Combine(other, "entry"), "other")
        let link = dir.ChildPath("entry")
        let _ = File.CreateSymbolicLink(link, "parent/entry")
        let moved = dir.ChildPath("moved")

        let _ = Assert.ThrowsAny[IOException](() -> AtomicFileWriter.WriteCore(link, false, stream -> {
            stream.WriteByte(42)
            if moveParent {
                Directory.Move(parent, moved)
                Directory.Move(other, parent)
            } else {
                File.Delete(link)
                let _ = File.CreateSymbolicLink(link, "other/entry")
            }
        }, (stream, durable) -> stream.Flush(durable), _ -> Assert.Fail("Unexpected retry.")))

        let previous = Assert.Single(Directory.GetFileSystemEntries(if moveParent { moved } else { parent }))
        Assert.Equal("old", File.ReadAllText(previous))
        Assert.Equal("other", File.ReadAllText(link))
    }

    @OsFact(TestOs.Unix, "Injects a Unix directory fsync failure after the rename.")
    public func SyncFailureReportsUnconfirmedDurabilityWithoutUndoingTheRename() {
        using let dir = TestTempDirectory("atomic-directory-sync")
        let path = dir.ChildPath("entry")
        File.WriteAllText(path, "old")
        let injected = IOException("injected directory fsync failure")

        let failure = Assert.Throws[IOException](() -> AtomicFileWriter.WriteCore(path, true, stream -> stream.WriteByte(42),
            (stream, durable) -> stream.Flush(durable), _ -> Assert.Fail("Unexpected retry."), nil, directory -> {
                Assert.True(UnixFilePermissions.Read(dir.Path).SameIdentity(UnixFilePermissions.Read(directory)))
                Assert.Equal[uint8]([]uint8{42}, File.ReadAllBytes(path))
                throw injected
            }))

        Assert.Contains("durable commit is unconfirmed", failure.Message)
        Assert.Same(injected, failure.InnerException)
        Assert.Equal[uint8]([]uint8{42}, File.ReadAllBytes(path))
        Assert.Equal(path, Assert.Single(Directory.GetFileSystemEntries(dir.Path)))
    }

    @SkippableTheory
    @InlineData(false)
    @InlineData(true)
    public func LinuxCopiesExactAccessAclAndRejectsLateAclChange(changeTarget bool) {
        Skip.IfNot(TestOsFilter.IsCurrentOsIncluded(TestOs.Linux), TestOsFilter.ValidateAndFormatSkipReason(
            TestOs.Linux, "Uses a POSIX access ACL with a group mask broader than the group entry."))
        using let dir = TestTempDirectory("atomic-linux-acl")
        let path = dir.ChildPath("entry")
        File.WriteAllText(path, "old")
        using let original = File.OpenHandle(path, FileMode.Open, FileAccess.ReadWrite)
        TestAtomicAcl.InstallLinuxAcl(original)
        let expected = TestAtomicAcl.ReadLinuxAccessAcl(original)
        Assert.NotEmpty(expected)
        let mode = UnixFilePermissions.Read(original).PermissionBits
        let run = () -> AtomicFileWriter.WriteCore(path, false, stream -> {
            Assert.Equal[uint8](expected, TestAtomicAcl.ReadLinuxAccessAcl(stream.SafeFileHandle))
            Assert.Equal(mode, UnixFilePermissions.Read(stream.SafeFileHandle).PermissionBits)
            if changeTarget { TestAtomicAcl.InstallLinuxAcl(original, namedRights: 4) }
            stream.WriteByte(42)
        }, (stream, durable) -> stream.Flush(durable), _ -> Assert.Fail("Unexpected retry."))

        if changeTarget {
            Assert.Throws[IOException](run)
            Assert.Equal("old", File.ReadAllText(path))
        } else {
            run()
            using let published = File.OpenHandle(path)
            Assert.Equal[uint8](expected, TestAtomicAcl.ReadLinuxAccessAcl(published))
            Assert.Equal(mode, UnixFilePermissions.Read(published).PermissionBits)
            Assert.Equal[uint8]([]uint8{42}, File.ReadAllBytes(path))
        }
        Assert.Equal(path, Assert.Single(Directory.GetFileSystemEntries(dir.Path)))
    }

    @SkippableTheory
    @InlineData(0)
    @InlineData(1)
    @InlineData(2)
    public func LinuxDefaultAclDoesNotOverrideDestinationPolicy(targetKind int32) {
        Skip.IfNot(OperatingSystem.IsLinux(), TestOsFilter.ValidateAndFormatSkipReason(TestOs.Linux, "Uses POSIX default ACLs."))
        if !OperatingSystem.IsLinux() { return }
        using let dir = TestTempDirectory("atomic-linux-default-acl")
        let path = dir.ChildPath("entry")
        let privateMode = UnixFileMode.UserRead | UnixFileMode.UserWrite
        let groupReadable = privateMode | UnixFileMode.GroupRead
        if targetKind == 1 {
            File.WriteAllText(path, "old")
            File.SetUnixFileMode(path, groupReadable)
        }
        {
            using let directory = UnixFilePermissions.OpenDirectory(dir.Path)
            TestAtomicAcl.InstallLinuxAcl(directory, defaults: true)
        }
        let probe = dir.ChildPath("inherited")
        {
            let options = FileStreamOptions{Mode: FileMode.CreateNew, Access: FileAccess.Write, UnixCreateMode: privateMode}
            using let stream = FileStream(probe, options)
            Skip.If(TestAtomicAcl.ReadLinuxAccessAcl(stream.SafeFileHandle).Length == 0,
                "The test filesystem does not inherit POSIX default ACLs.")
        }
        var expected = Array.Empty[uint8]()
        var mode = if targetKind == 1 { groupReadable } else { privateMode }
        if targetKind == 2 {
            File.Move(probe, path)
            using let handle = File.OpenHandle(path)
            expected = TestAtomicAcl.ReadLinuxAccessAcl(handle)
            mode = File.GetUnixFileMode(handle)
        } else {
            File.Delete(probe)
        }

        AtomicFileWriter.WriteCore(path, false, stream -> {
            Assert.Equal[uint8](expected, TestAtomicAcl.ReadLinuxAccessAcl(stream.SafeFileHandle))
            stream.WriteByte(42)
        }, (stream, durable) -> stream.Flush(durable), _ -> Assert.Fail("Unexpected retry."))

        using let published = File.OpenHandle(path)
        Assert.Equal[uint8](expected, TestAtomicAcl.ReadLinuxAccessAcl(published))
        Assert.Equal(mode, File.GetUnixFileMode(published))
        Assert.Equal[uint8]([]uint8{42}, File.ReadAllBytes(path))
        Assert.Equal(path, Assert.Single(Directory.GetFileSystemEntries(dir.Path)))
    }

    @OsFact(TestOs.MacOS, "Checks for inheritable Darwin ACL entries before staging.")
    public func DarwinRejectsInheritableParentAclBeforeCreatingAStage() {
        using let dir = TestTempDirectory("atomic-darwin-acl")
        let path = dir.ChildPath("entry")
        File.WriteAllText(path, "old")
        DarwinChmod(dir.Path, "+a", "everyone allow read,file_inherit")

        let failure = Assert.Throws[IOException](() -> AtomicFileWriter.WriteCore(path, false,
            _ -> Assert.Fail("No file staged."), (_, _) -> Assert.Fail("No file staged."),
            _ -> Assert.Fail("Unexpected retry.")))

        Assert.Contains("inheritable ACL", failure.Message)
        Assert.Equal("old", File.ReadAllText(path))
        Assert.Equal(path, Assert.Single(Directory.GetFileSystemEntries(dir.Path)))
    }

    @OsTheory(TestOs.MacOS, "Uses explicit or inherited Darwin ACLs on the target.")
    @InlineData(false)
    @InlineData(true)
    public func DarwinCopiesTargetAclAndAcceptsDenyOnlyParent(inherit bool) {
        using let dir = TestTempDirectory("atomic-darwin-target-acl")
        let path = dir.ChildPath("entry")
        DarwinChmod(dir.Path, "+a", if inherit { "everyone deny execute,file_inherit,only_inherit" } else { "everyone deny delete" })
        try {
            File.WriteAllText(path, "old")
            if !inherit { DarwinChmod(path, "+a", "everyone allow readattr") }
            using let original = File.OpenHandle(path)
            let expected = UnixFilePermissions.ReadAcl(original)
            Assert.NotEmpty(expected)
            File.SetUnixFileMode(path, UnixFileMode(0))

            AtomicFileWriter.WriteCore(path, false, stream -> {
                Assert.Equal[uint8](expected, UnixFilePermissions.ReadAcl(stream.SafeFileHandle))
                stream.WriteByte(42)
            }, (stream, durable) -> stream.Flush(durable), _ -> Assert.Fail("Unexpected retry."))

            Assert.Equal(UnixFileMode(0), File.GetUnixFileMode(path))
            File.SetUnixFileMode(path, UnixFileMode.UserRead | UnixFileMode.UserWrite)
            using let published = File.OpenHandle(path)
            Assert.Equal[uint8](expected, UnixFilePermissions.ReadAcl(published))
            Assert.Equal[uint8]([]uint8{42}, File.ReadAllBytes(path))
        } finally {
            DarwinChmod(dir.Path, "-N")
        }
    }

    @OsFact(TestOs.MacOS, "Uses a Darwin inheritable allow entry naming only the current user.")
    public func DarwinRemovesSafeInheritedAclOnNewFile() {
        using let dir = TestTempDirectory("atomic-darwin-new")
        let path = dir.ChildPath("entry")
        DarwinChmod(dir.Path, "+a", "user:${Environment.UserName} allow read,file_inherit")
        AtomicFileWriter.WriteCore(path, false, stream -> {
            Assert.Empty(UnixFilePermissions.ReadAcl(stream.SafeFileHandle))
            stream.WriteByte(42)
        }, (stream, durable) -> stream.Flush(durable), _ -> Assert.Fail("Unexpected retry."))

        using let published = File.OpenHandle(path)
        Assert.Empty(UnixFilePermissions.ReadAcl(published))
        Assert.Equal(UnixFileMode.UserRead | UnixFileMode.UserWrite, UnixFilePermissions.Read(published).PermissionBits)

        using let lease = AdvisoryFileLock.TryOpenUnixLease(path + ".lock")
        Assert.Empty(UnixFilePermissions.ReadAcl(lease!!))
    }

    private func DarwinChmod(path string, option string, entry string? = nil) {
        let chmod = ProcessStartInfo{FileName: "/bin/chmod", UseShellExecute: false}
        chmod.ArgumentList.Add(option)
        if entry != nil { chmod.ArgumentList.Add(entry) }
        chmod.ArgumentList.Add(path)
        using let process = Process.Start(chmod)!!
        Assert.True(process.WaitForExit(TestLiveness.Watchdog), "chmod did not finish.")
        Assert.Equal(0, process.ExitCode)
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

    @WindowsAtomicFact
    public func WindowsReplacementPreservesRelativeSymlink() {
        using let dir = TestTempDirectory("atomic-windows-link")
        let path = dir.ChildPath("entry")
        File.WriteAllText(path, "old")
        let link = dir.ChildPath("link")
        WindowsAtomicTestPaths.CreateSymlinkOrSkip(link, "entry")

        AtomicFileWriter.Write(link, ReadOnlyMemory[uint8]([]uint8{42}))

        Assert.Equal("entry", FileInfo(link).LinkTarget)
        Assert.Equal[uint8]([]uint8{42}, File.ReadAllBytes(path))
        Assert.Equal(2, Directory.GetFileSystemEntries(dir.Path).Length)
    }

    @WindowsAtomicFact
    public func WindowsLongSymlinkPathUpdatesShortLocalReferent() {
        using let dir = TestTempDirectory("atomic-windows-long-link")
        let target = dir.ChildPath("entry")
        File.WriteAllText(target, "old")
        var parent = dir.Path
        while parent.Length <= 260 { parent = Path.Combine(parent, String('a', 70)) }
        let _ = Directory.CreateDirectory(parent)
        let link = Path.Combine(parent, "link")
        Assert.True(target.Length < 260)
        WindowsAtomicTestPaths.CreateSymlinkOrSkip(link, target)

        AtomicFileWriter.Write(link, ReadOnlyMemory[uint8]([]uint8{42}))

        Assert.NotNull(FileInfo(link).LinkTarget)
        Assert.Equal[uint8]([]uint8{42}, File.ReadAllBytes(target))
        Assert.Equal(link, Assert.Single(Directory.GetFileSystemEntries(parent)))
    }

    @WindowsAtomicFact
    public func WindowsDanglingSymlinkFailsWithoutCreatingFiles() {
        using let dir = TestTempDirectory("atomic-windows-dangling")
        let link = dir.ChildPath("link")
        WindowsAtomicTestPaths.CreateSymlinkOrSkip(link, "missing")

        let failure = Assert.Throws[FileNotFoundException](() -> AtomicFileWriter.WriteCore(link, false,
            _ -> Assert.Fail("No file staged."), (_, _) -> Assert.Fail("No file staged."),
            _ -> Assert.Fail("Unexpected retry.")))

        Assert.Equal(link, failure.FileName)
        Assert.Contains("target 'missing'", failure.Message)
        Assert.Equal("missing", FileInfo(link).LinkTarget)
        Assert.False(File.Exists(dir.ChildPath("missing")))
        Assert.Equal(link, Assert.Single(Directory.GetFileSystemEntries(dir.Path)))
    }

    @WindowsAtomicFact
    public func WindowsSmbReplacementPreservesDacl() {
        using let dir = TestTempDirectory("atomic-windows-smb")
        let path = dir.ChildPath("entry")
        File.WriteAllText(path, "old")
        let unc = WindowsAtomicTestPaths.AdminSharePathOrSkip(path)
        let expected = FileSystemAclExtensions.GetAccessControl(FileInfo(path), AccessControlSections.Access)
            .GetSecurityDescriptorSddlForm(AccessControlSections.Access)

        AtomicFileWriter.Write(unc, ReadOnlyMemory[uint8]([]uint8{42}))

        Assert.Equal[uint8]([]uint8{42}, File.ReadAllBytes(path))
        let actual = FileSystemAclExtensions.GetAccessControl(FileInfo(path), AccessControlSections.Access)
        AssertDaclEntries(expected, actual)
        Assert.Equal(path, Assert.Single(Directory.GetFileSystemEntries(dir.Path)))
    }

    @OsFact(TestOs.Windows, "Windows directory-data access pins the parent against rename.")
    public func WindowsPinsTheParentUntilPublication() {
        using let dir = TestTempDirectory("atomic-windows-pin")
        let parent = dir.ChildPath("parent")
        let _ = Directory.CreateDirectory(parent)
        let path = Path.Combine(parent, "entry")

        AtomicFileWriter.WriteCore(path, false, stream -> {
            let _ = Assert.ThrowsAny[IOException](() -> Directory.Move(parent, dir.ChildPath("moved")))
            stream.WriteByte(42)
        }, (stream, durable) -> stream.Flush(durable), _ -> Assert.Fail("Unexpected retry."))

        Assert.Equal[uint8]([]uint8{42}, File.ReadAllBytes(path))
        Assert.Equal(path, Assert.Single(Directory.GetFileSystemEntries(parent)))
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

    @OsFact(TestOs.Windows, "Changes the destination DACL between Windows rename attempts.")
    public func WindowsRetryRevalidatesTheDacl() {
        using let dir = TestTempDirectory("atomic-retry-dacl")
        let path = dir.ChildPath("entry")
        File.WriteAllText(path, "old")
        using let reader = FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite)
        var retries = 0

        let failure = Assert.Throws[IOException](() -> AtomicFileWriter.WriteCore(path, false,
            stream -> stream.WriteByte(42), (stream, durable) -> stream.Flush(durable), _ -> {
                retries++
                reader.Dispose()
                let info = FileInfo(path)
                let dacl = FileSystemAclExtensions.GetAccessControl(info, AccessControlSections.Access)
                dacl.SetAccessRuleProtection(!dacl.AreAccessRulesProtected, true)
                FileSystemAclExtensions.SetAccessControl(info, dacl)
            }))

        Assert.Equal(1, retries)
        Assert.Contains("changed before commit", failure.Message)
        Assert.Equal("old", File.ReadAllText(path))
        Assert.Equal(path, Assert.Single(Directory.GetFileSystemEntries(dir.Path)))
    }

    @OsTheory(TestOs.Windows, "Windows enforces staging share modes and inherits directory ACEs.")
    @InlineData(false)
    @InlineData(true)
    public func WindowsKeepsInheritedDaclAndDeniesStagingRename(durable bool) {
        using let dir = TestTempDirectory("atomic-inherited")
        let path = dir.ChildPath("entry")
        let other = dir.ChildPath("other")
        let parent = DirectoryInfo(dir.Path)
        let parentAccess = FileSystemAclExtensions.GetAccessControl(parent, AccessControlSections.Access)
        let reader = SecurityIdentifier(WellKnownSidType.BuiltinUsersSid, nil)
        parentAccess.AddAccessRule(FileSystemAccessRule(reader, FileSystemRights.Read,
            InheritanceFlags.ObjectInherit, PropagationFlags.None, AccessControlType.Allow))
        FileSystemAclExtensions.SetAccessControl(parent, parentAccess)
        File.WriteAllText(path, "old")
        let expected = FileSystemAclExtensions.GetAccessControl(FileInfo(path), AccessControlSections.Access)
            .GetSecurityDescriptorSddlForm(AccessControlSections.Access)
        Assert.Contains("ID;", expected)

        AtomicFileWriter.WriteCore(path, durable, stream -> {
            let stage = Assert.Single(Directory.GetFiles(dir.Path).Where(entry -> entry != path))
            let _ = Assert.ThrowsAny[IOException](() -> File.Move(stage, other))
            stream.WriteByte(42)
        }, (stream, toDisk) -> stream.Flush(toDisk), _ -> Assert.Fail("Unexpected retry."))

        let actual = FileSystemAclExtensions.GetAccessControl(FileInfo(path), AccessControlSections.Access)
        Assert.Equal(expected, actual.GetSecurityDescriptorSddlForm(AccessControlSections.Access))
        Assert.Equal[uint8]([]uint8{42}, File.ReadAllBytes(path))
        Assert.Equal(path, Assert.Single(Directory.GetFileSystemEntries(dir.Path)))
    }

    @OsFact(TestOs.Windows, "Needs Windows DACL inheritance and handle-based security inspection.")
    public func WindowsReplacementStageStartsWithOnlyTheCurrentUsersRights() {
        using let dir = TestTempDirectory("atomic-private-stage")
        using let identity = WindowsIdentity.GetCurrent()
        let user = identity.User!!
        let users = SecurityIdentifier(WellKnownSidType.BuiltinUsersSid, nil)
        let parent = DirectoryInfo(dir.Path)
        let parentAccess = FileSystemAclExtensions.GetAccessControl(parent, AccessControlSections.Access)
        let mutation = FileSystemRights.ChangePermissions | FileSystemRights.TakeOwnership
        parentAccess.AddAccessRule(FileSystemAccessRule(users, mutation, InheritanceFlags.ObjectInherit,
            PropagationFlags.InheritOnly, AccessControlType.Allow))
        FileSystemAclExtensions.SetAccessControl(parent, parentAccess)

        let path = dir.ChildPath("replacement")
        File.WriteAllText(path, "old")
        let info = FileInfo(path)
        let access = FileSecurity()
        access.SetAccessRuleProtection(true, false)
        access.AddAccessRule(FileSystemAccessRule(user, FileSystemRights.FullControl, AccessControlType.Allow))
        FileSystemAclExtensions.SetAccessControl(info, access)

        let ordinary = dir.ChildPath("ordinary")
        File.WriteAllBytes(ordinary, Array.Empty[uint8]())
        let sections = AccessControlSections.Access | AccessControlSections.Owner
        let defaultSecurity = FileSystemAclExtensions.GetAccessControl(FileInfo(ordinary), sections)
        let defaultDacl = defaultSecurity.GetSecurityDescriptorSddlForm(AccessControlSections.Access)
        File.Delete(ordinary)
        let created = dir.ChildPath("new")
        AtomicFileWriter.WriteCore(created, false, stream -> {
            let stageAcl = FileSystemAclExtensions.GetAccessControl(stream)
            Assert.True(stageAcl.AreAccessRulesProtected)
            let rule = Assert.Single(stageAcl.GetAccessRules(true, true, typeof(SecurityIdentifier)).Cast[FileSystemAccessRule]())
            Assert.Equal[IdentityReference](user, rule.IdentityReference)
            stream.WriteByte(17)
        }, (stream, durable) -> stream.Flush(durable), _ -> Assert.Fail("Unexpected retry."))
        let newAccess = FileSystemAclExtensions.GetAccessControl(FileInfo(created), sections)
        Assert.Equal(defaultSecurity.GetOwner(typeof(SecurityIdentifier)), newAccess.GetOwner(typeof(SecurityIdentifier)))
        AssertDaclEntries(defaultDacl, newAccess)
        let inherited = newAccess
            .GetAccessRules(true, true, typeof(SecurityIdentifier))
        Assert.Contains(inherited.Cast[FileSystemAccessRule](), rule ->
            rule.IsInherited && rule.IdentityReference.Equals(users) && (rule.FileSystemRights & mutation) == mutation)

        var inspected = false
        AtomicFileWriter.WriteCore(path, false, stream -> {
            Assert.True(inspected)
            stream.WriteByte(42)
        }, (stream, durable) -> stream.Flush(durable), _ -> Assert.Fail("Unexpected retry."),
            inspectWindowsStage: handle -> {
                using let borrowed = Microsoft.Win32.SafeHandles.SafeFileHandle(handle.DangerousGetHandle(), false)
                using let stream = FileStream(borrowed, FileAccess.Write)
                let initial = FileSystemAclExtensions.GetAccessControl(stream)
                Assert.True(initial.AreAccessRulesProtected)
                Assert.Equal[IdentityReference](user, initial.GetOwner(typeof(SecurityIdentifier)))
                let rule = Assert.Single(initial.GetAccessRules(true, true, typeof(SecurityIdentifier)).Cast[FileSystemAccessRule]())
                Assert.False(rule.IsInherited)
                Assert.Equal[IdentityReference](user, rule.IdentityReference)
                Assert.Equal(AccessControlType.Allow, rule.AccessControlType)
                Assert.Equal(FileSystemRights.FullControl, rule.FileSystemRights)
                inspected = true
            })

        Assert.Equal[uint8]([]uint8{42}, File.ReadAllBytes(path))
        Assert.Equal(2, Directory.GetFileSystemEntries(dir.Path).Length)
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
        if !inherit { access.AddAccessRule(FileSystemAccessRule(reader, FileSystemRights.ExecuteFile, AccessControlType.Deny)) }
        FileSystemAclExtensions.SetAccessControl(info, access)
        let expected = FileSystemAclExtensions.GetAccessControl(info, AccessControlSections.Access)
            .GetSecurityDescriptorSddlForm(AccessControlSections.Access)
        Assert.Equal(!inherit, FileSystemAclExtensions.GetAccessControl(info, AccessControlSections.Access).AreAccessRulesProtected)
        if inherit { Assert.Contains("ID;", expected) }

        let failure = IOException("injected flush failure after applying the target ACL")
        let run = () -> AtomicFileWriter.WriteCore(path, false, stream -> {
            AssertDaclEntries(expected, FileSystemAclExtensions.GetAccessControl(stream))
            stream.WriteByte(42)
        }, (stream, durable) -> {
            AssertDaclEntries(expected, FileSystemAclExtensions.GetAccessControl(stream))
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
        AssertDaclEntries(expected, actual)
        Assert.Equal(path, Assert.Single(Directory.GetFileSystemEntries(dir.Path)))
    }

    @OsFact(TestOs.Windows, "Injects a failure while applying the replacement DACL.")
    public func WindowsDaclApplyFailureLeavesTargetUnchanged() {
        using let dir = TestTempDirectory("atomic-dacl-apply")
        let path = dir.ChildPath("entry")
        File.WriteAllText(path, "old")
        let info = FileInfo(path)
        let expected = FileSystemAclExtensions.GetAccessControl(info, AccessControlSections.Access)
            .GetSecurityDescriptorSddlForm(AccessControlSections.Access)
        let injected = IOException("injected DACL apply failure")
        let error = Assert.Throws[IOException](() -> AtomicFileWriter.WriteCore(path, false,
            _ -> Assert.Fail("Payload must not be written."), (_, _) -> Assert.Fail("Payload must not be flushed."),
            _ -> Assert.Fail("Unexpected retry."), applyWindowsDacl: _ -> { throw injected }))
        Assert.Same(injected, error)
        Assert.Equal("old", File.ReadAllText(path))
        AssertDaclEntries(expected, FileSystemAclExtensions.GetAccessControl(info, AccessControlSections.Access))
        Assert.Equal(path, Assert.Single(Directory.GetFileSystemEntries(dir.Path)))
    }

    @OsTheory(TestOs.Windows, "Needs Windows owner, DACL, and sharing checks on the renamed handle.")
    @InlineData(false)
    @InlineData(true)
    public func WindowsNewFileFinalizesAfterPrivateRenameOrRollsBack(failFinalization bool) {
        using let dir = TestTempDirectory("atomic-new-finalize")
        using let identity = WindowsIdentity.GetCurrent()
        let path = dir.ChildPath("entry")
        let injected = IOException("injected finalization failure", -2147024891)
        var inspected = false
        let write = () -> AtomicFileWriter.WriteCore(path, false, stream -> {
            Assert.False(File.Exists(path))
            stream.WriteByte(42)
        }, (stream, durable) -> stream.Flush(durable), _ -> Assert.Fail("Unexpected retry."),
            applyWindowsDacl: handle -> {
                Assert.Equal(path, Assert.Single(Directory.GetFileSystemEntries(dir.Path)))
                let _ = Assert.Throws[IOException](() -> { using let input = File.OpenRead(path) })
                using let borrowed = SafeFileHandle(handle.DangerousGetHandle(), false)
                using let stream = FileStream(borrowed, FileAccess.Write)
                let security = FileSystemAclExtensions.GetAccessControl(stream)
                Assert.True(security.AreAccessRulesProtected)
                Assert.Equal[IdentityReference](identity.User!!, security.GetOwner(typeof(SecurityIdentifier)))
                let rule = Assert.Single(security.GetAccessRules(true, true, typeof(SecurityIdentifier)).Cast[FileSystemAccessRule]())
                Assert.Equal[IdentityReference](identity.User!!, rule.IdentityReference)
                Assert.False(rule.IsInherited)
                inspected = true
                if failFinalization { throw injected }
            })
        if failFinalization {
            Assert.Same(injected, Assert.Throws[IOException](write))
            Assert.Empty(Directory.GetFileSystemEntries(dir.Path))
        } else {
            write()
            Assert.Equal[uint8]([]uint8{42}, File.ReadAllBytes(path))
        }
        Assert.True(inspected)
    }

    @OsFact(TestOs.Windows, "Needs Windows POSIX disposition with a concurrent security-only handle.")
    public func WindowsRollbackFreesTheNameWhileAMetadataHandleIsOpen() {
        using let dir = TestTempDirectory("atomic-unlink")
        let path = dir.ChildPath("entry")
        let injected = IOException("injected finalization failure")
        var metadata SafeFileHandle? = nil
        try {
            let failure = Assert.Throws[IOException](() -> AtomicFileWriter.WriteCore(path, false,
                stream -> stream.WriteByte(42), (stream, durable) -> stream.Flush(durable),
                _ -> Assert.Fail("Unexpected retry."), applyWindowsDacl: _ -> {
                    let (handle, error) = WindowsAtomicTestPaths.OpenMetadata(path, FileSystemRights.ReadPermissions)
                    metadata = handle
                    Assert.False(handle.IsInvalid, "Opening security-only handle failed: $error.")
                    throw injected
                }))
            Assert.Same(injected, failure)
            Assert.Empty(Directory.GetFileSystemEntries(dir.Path))
            using let replacement = FileStream(path, FileMode.CreateNew, FileAccess.Write)
            replacement.WriteByte(17)
        } finally {
            metadata?.Dispose()
        }
    }

    @OsFact(TestOs.Windows, "Uses Windows security descriptors but does not require an elevated token.")
    public func WindowsDefaultOwnerAndOwnerRightsShareTheSameSecurityUpdate() {
        let defaults = RawSecurityDescriptor("O:BAD:AI(D;ID;WD;;;OW)")
        let (information, requested) = WindowsAtomicFile.DefaultFileSecurityUpdate(defaults, "entry")
        Assert.Equal(5u, information) // OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION
        Assert.Equal(SecurityIdentifier(WellKnownSidType.BuiltinAdministratorsSid, nil), requested.Owner)
        Assert.Equal(defaults.DiscretionaryAcl!![0], requested.DiscretionaryAcl!![0])
    }

    @SkippableFact
    public func WindowsNewFileUsesTokenDefaultOwnerWhenItDiffersFromUser() {
        Skip.IfNot(TestOsFilter.IsCurrentOsIncluded(TestOs.Windows), TestOsFilter.ValidateAndFormatSkipReason(
            TestOs.Windows, "Needs a Windows token default owner."))
        using let identity = WindowsIdentity.GetCurrent()
        if !identity.User!!.Equals(identity.Owner) {
            VerifyNewFileTokenOwner()
        } else {
            let admin = SecurityIdentifier(WellKnownSidType.BuiltinAdministratorsSid, nil)
            Skip.IfNot(WindowsPrincipal(identity).IsInRole(admin), "Requires a token with an owner-capable Administrators group.")
            using let token = WindowsAtomicTestToken.WithOwner(identity.AccessToken, admin)
            WindowsIdentity.RunImpersonated(token, VerifyNewFileTokenOwner)
        }
    }

    private func VerifyNewFileTokenOwner() {
        using let identity = WindowsIdentity.GetCurrent()
        let owner = identity.Owner!!
        Assert.NotEqual(identity.User!!, owner)
        using let dir = TestTempDirectory("atomic-token-owner")
        let parent = DirectoryInfo(dir.Path)
        let acl = FileSystemAclExtensions.GetAccessControl(parent, AccessControlSections.Access)
        let creator = SecurityIdentifier(WellKnownSidType.CreatorOwnerSid, nil)
        acl.AddAccessRule(FileSystemAccessRule(creator, FileSystemRights.FullControl, InheritanceFlags.ObjectInherit,
            PropagationFlags.InheritOnly, AccessControlType.Allow))
        FileSystemAclExtensions.SetAccessControl(parent, acl)
        let ordinary = dir.ChildPath("ordinary")
        let atomic = dir.ChildPath("atomic")
        File.WriteAllText(ordinary, "ordinary")
        AtomicFileWriter.Write(atomic, ReadOnlyMemory[uint8]([]uint8{42}))
        let sections = AccessControlSections.Owner | AccessControlSections.Access
        let expected = FileSystemAclExtensions.GetAccessControl(FileInfo(ordinary), sections)
        let actual = FileSystemAclExtensions.GetAccessControl(FileInfo(atomic), sections)
        Assert.Equal[IdentityReference](owner, expected.GetOwner(typeof(SecurityIdentifier)))
        Assert.Equal[IdentityReference](owner, actual.GetOwner(typeof(SecurityIdentifier)))
        AssertDaclEntries(expected.GetSecurityDescriptorSddlForm(AccessControlSections.Access), actual)
    }

    private func AssertDaclEntries(expectedSddl string, actual FileSecurity) {
        let expected = RawSecurityDescriptor(expectedSddl)
        let descriptor = RawSecurityDescriptor(actual.GetSecurityDescriptorSddlForm(AccessControlSections.Access))
        Assert.Equal(expected.ControlFlags, descriptor.ControlFlags)
        // The fixture adds only allow rules; the order of those entries is immaterial.
        Assert.Equal[string](DaclEntries(expected.DiscretionaryAcl!!), DaclEntries(descriptor.DiscretionaryAcl!!))
    }

    private func DaclEntries(acl RawAcl) List[string] {
        let entries = List[string]()
        var i = 0
        while i < acl.Count {
            let ace = acl[i]
            let bytes = [ace.BinaryLength]uint8
            ace.GetBinaryForm(bytes, 0)
            entries.Add(Convert.ToHexString(bytes))
            i++
        }
        entries.Sort(StringComparer.Ordinal)
        return entries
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

    shared {
        private const PrivateDirectoryMode UnixFileMode = UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute
    }
}

// A concurrent Darwin spawn can retain the close-on-exec lease descriptor until exec.
@CollectionDefinition("Darwin lease publication", DisableParallelization: true)
public class DarwinLeasePublicationCollection {}

@Collection("Darwin lease publication")
public class AtomicFileWriterDarwinLeaseTests {
    @OsTheory(TestOs.MacOS, "Races two first-time Darwin lease publications.")
    @InlineData(false)
    @InlineData(true)
    public async func DarwinRacingLeasePublishersLockOneInodeAndRemoveTheLosingStage(gateSecond bool) Task {
        using let dir = TestTempDirectory("atomic-darwin-lease")
        let path = dir.ChildPath("entry.lock")
        using let barrier = Barrier(2)
        using let firstLocked = ManualResetEventSlim()
        let rendezvous = () -> Assert.True(barrier.SignalAndWait(TestLiveness.Watchdog))
        let publish = (waitForFirst bool) -> {
            using let lease = AdvisoryFileLock.TryOpenUnixLease(path, () -> {
                rendezvous()
                if waitForFirst { Assert.True(firstLocked.Wait(TestLiveness.Watchdog)) }
            })
            if gateSecond && !waitForFirst {
                Assert.NotNull(lease)
                // An overwrite by the second publisher would now let both hold a lock.
                firstLocked.Set()
            }
            // Neither publisher may release its lease until both have attempted acquisition.
            rendezvous()
            let identity UnixFileStatus? = if lease != nil { UnixFilePermissions.Read(lease) } else { nil }
            return identity
        }
        let first = TestLiveness.RunDedicated[UnixFileStatus?](() -> publish(false))
        let second = TestLiveness.RunDedicated[UnixFileStatus?](() -> publish(gateSecond))

        let results = await Task.WhenAll[UnixFileStatus?](first, second)
        let winner = Assert.Single(results.OfType[UnixFileStatus]())
        using let reopened = AdvisoryFileLock.TryOpenUnixLease(path)
        Assert.NotNull(reopened)
        Assert.True(winner.SameIdentity(UnixFilePermissions.Read(reopened!!)))
        Assert.Equal(path, Assert.Single(Directory.GetFileSystemEntries(dir.Path)))
    }
}

@CollectionDefinition("Process current directory", DisableParallelization: true)
public class ProcessCurrentDirectoryCollection {}

@Collection("Process current directory")
public class AtomicFileWriterWindowsUncTests {
    @WindowsAtomicFact
    public func WindowsUncSymlinkNeverResolvesAgainstTheCurrentDirectory() {
        using let dir = TestTempDirectory("atomic-windows-unc-link")
        let actual = dir.ChildPath("entry")
        File.WriteAllText(actual, "old")
        let unc = WindowsAtomicTestPaths.AdminSharePathOrSkip(actual)
        let link = dir.ChildPath("link")
        WindowsAtomicTestPaths.CreateSymlinkOrSkip(link, unc)
        let spelling = FileInfo(link).LinkTarget
        let decoy = dir.ChildPath("UNC" + unc.Substring(1))
        let _ = Directory.CreateDirectory(Path.GetDirectoryName(decoy)!!)
        File.WriteAllText(decoy, "unrelated")
        let previous = Directory.GetCurrentDirectory()
        try {
            Directory.SetCurrentDirectory(dir.Path)
            AtomicFileWriter.Write(link, ReadOnlyMemory[uint8]([]uint8{42}))
        } finally {
            Directory.SetCurrentDirectory(previous)
        }

        Assert.Equal(spelling, FileInfo(link).LinkTarget)
        Assert.Equal[uint8]([]uint8{42}, File.ReadAllBytes(actual))
        Assert.Equal("unrelated", File.ReadAllText(decoy))
        Assert.Empty(Directory.GetFiles(dir.Path, ".galaxy-*"))
    }
}

@AttributeUsage(AttributeTargets.Method, AllowMultiple: false)
public class WindowsAtomicFactAttribute : SkippableFactAttribute {
    public init() {
        if !OperatingSystem.IsWindows() {
            Skip = TestOsFilter.ValidateAndFormatSkipReason(TestOs.Windows, "Uses Windows file symlinks or SMB shares.")
        }
    }
}

internal shared class WindowsAtomicTestToken {
    internal func WithOwner(original SafeAccessTokenHandle, owner SecurityIdentifier) SafeAccessTokenHandle {
        let access = TokenAccessLevels.Query | TokenAccessLevels.Duplicate |
            TokenAccessLevels.Impersonate | TokenAccessLevels.AdjustDefault
        let duplicated = DuplicateTokenEx(original, uint32(access), IntPtr.Zero, 2, 2, out let handle)
        Assert.True(duplicated != 0, "DuplicateTokenEx failed: ${Marshal.GetLastPInvokeError()}.")
        let token = SafeAccessTokenHandle(handle)
        try {
            let bytes = [owner.BinaryLength]uint8
            owner.GetBinaryForm(bytes, 0)
            let sid = Marshal.AllocHGlobal(bytes.Length)
            try {
                Marshal.Copy(bytes, 0, sid, bytes.Length)
                let changed = SetTokenInformation(token, 4, in sid, uint32(IntPtr.Size)) // TokenOwner
                Assert.True(changed != 0, "Setting TokenOwner failed: ${Marshal.GetLastPInvokeError()}.")
            } finally {
                Marshal.FreeHGlobal(sid)
            }
            return token
        } catch (Exception) {
            token.Dispose()
            rethrow
        }
    }

    @DllImport("advapi32.dll", SetLastError: true)
    private func DuplicateTokenEx(original SafeAccessTokenHandle, access uint32, attributes nint,
                                  level int32, kind int32, out token nint) int32;

    @DllImport("advapi32.dll", SetLastError: true)
    private func SetTokenInformation(token SafeAccessTokenHandle, kind int32, in owner nint, size uint32) int32;
}

internal shared class WindowsAtomicTestPaths {
    internal func OpenMetadata(path string, rights FileSystemRights) (SafeFileHandle, int32) {
        let name = Marshal.StringToHGlobalUni(path)
        try {
            let handle = OpenExisting(name, uint32(rights), 7, IntPtr.Zero, 3, 0, IntPtr.Zero)
            return (handle, Marshal.GetLastPInvokeError())
        } finally {
            Marshal.FreeHGlobal(name)
        }
    }

    @DllImport("kernel32.dll", EntryPoint: "CreateFileW", SetLastError: true)
    private func OpenExisting(name nint, access uint32, sharing uint32, security nint, disposition uint32,
                              flags uint32, template nint) SafeFileHandle;

    internal func CreateSymlinkOrSkip(link string, target string) {
        try {
            let _ = File.CreateSymbolicLink(link, target)
        } catch (e IOException) when (e.HResult & 0xFFFF) == 1314 {
            Skip.If(true, "Creating Windows symlinks requires symlink privilege or Developer Mode.")
        } catch (UnauthorizedAccessException) {
            Skip.If(true, "Access denied when creating the Windows symlink fixture.")
        }
    }

    internal func AdminSharePathOrSkip(path string) string {
        Skip.If(path.Length < 3 || path[1] != ':', "The test directory is not on a local drive.")
        let unc = "\\\\localhost\\" + path.Substring(0, 1) + "$" + path.Substring(2)
        Skip.IfNot(File.Exists(unc), "The local drive's SMB admin share is unavailable or inaccessible.")
        return unc
    }
}

@CollectionDefinition("Process umask", DisableParallelization: true)
public class ProcessUmaskCollection {}

@Collection("Process umask")
public class AtomicFileWriterUmaskTests {
    @OsFact(TestOs.Unix, "Uses a restrictive process umask to exercise private startup temp creation.")
    public func StartupTempDirectoryRestoresOwnerAccessUnderRestrictiveUmask() {
        using let dir = TestTempDirectory("startup-restrictive-umask")
        let data = WrapperArgumentTests.PrivateDataDirectory(dir)
        let previous = SetUmask(0x1C0u) // Mask all owner access, including read.
        try {
            using let temp = StartupTempDirectory(data)
            Assert.Equal(UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute,
                File.GetUnixFileMode(temp.Path))
        } finally {
            let _ = SetUmask(previous)
        }
        Assert.Empty(Directory.GetFileSystemEntries(data))
    }

    @OsFact(TestOs.Unix, "Requires a restrictive umask and an injected Unix chmod failure.")
    public func CleansUpAModeZeroStageWhenChmodFails() {
        using let dir = TestTempDirectory("atomic-restrictive-umask")
        let path = dir.ChildPath("entry")
        let injected = IOException("injected fchmod failure")
        let previous = SetUmask(0x1FF)
        try {
            let failure = Assert.Throws[IOException](() -> AtomicFileWriter.WriteCore(path, false,
                _ -> Assert.Fail("Payload must not be written."), (_, _) -> Assert.Fail("Payload must not be flushed."),
                _ -> Assert.Fail("Unexpected retry."), setUnixMode: (file, _) -> {
                    Assert.Equal(UnixFileMode(0), File.GetUnixFileMode(file))
                    throw injected
                }))
            Assert.Same(injected, failure)
        } finally {
            let _ = SetUmask(previous)
        }
        Assert.Empty(Directory.GetFileSystemEntries(dir.Path))
    }

    shared {
        private func SetUmask(mode uint32) uint32 ->
            if OperatingSystem.IsMacOS() { uint32(DarwinUmask(uint16(mode))) } else { LinuxUmask(mode) }

        @DllImport("libc", EntryPoint: "umask")
        private func LinuxUmask(mode uint32) uint32;
        @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "umask")
        private func DarwinUmask(mode uint16) uint16;
    }
}

internal shared class TestAtomicAcl {
    internal func ReadLinuxAccessAcl(handle SafeFileHandle) []uint8 {
        let name = Marshal.StringToCoTaskMemUTF8("system.posix_acl_access")
        try {
            let length = GetXattr(handle, name, IntPtr.Zero, UIntPtr.Zero)
            if length == IntPtr(-1) {
                let error = Marshal.GetLastPInvokeError()
                Skip.If(error == 95, "The test filesystem does not support POSIX ACLs.")
                Assert.Equal(61, error) // ENODATA
                return Array.Empty[uint8]()
            }
            let buffer = Marshal.AllocHGlobal(length)
            try {
                Assert.Equal(length, GetXattr(handle, name, buffer, nuint(length.ToInt64())))
                let bytes = [length.ToInt32()]uint8
                Marshal.Copy(buffer, bytes, 0, bytes.Length)
                return bytes
            } finally {
                Marshal.FreeHGlobal(buffer)
            }
        } finally {
            Marshal.FreeCoTaskMem(name)
        }
    }

    internal func InstallLinuxAcl(handle SafeFileHandle, defaults bool = false, namedRights uint8 = 6) {
        // Linux POSIX ACL xattr v2: named user rw, owning group r, mask rw, other none.
        let acl = []uint8{
            2, 0, 0, 0,
            1, 0, if defaults { uint8(7) } else { uint8(6) }, 0, 255, 255, 255, 255,
            2, 0, namedRights, 0, if UnixFilePermissions.EffectiveUser() == 65534 { uint8(253) } else { uint8(254) }, 255, 0, 0,
            4, 0, 4, 0, 255, 255, 255, 255,
            16, 0, 6, 0, 255, 255, 255, 255,
            32, 0, 0, 0, 255, 255, 255, 255
        }
        let name = Marshal.StringToCoTaskMemUTF8(if defaults { "system.posix_acl_default" } else { "system.posix_acl_access" })
        let bytes = Marshal.AllocHGlobal(acl.Length)
        try {
            Marshal.Copy(acl, 0, bytes, acl.Length)
            if SetXattr(handle, name, bytes, nuint(acl.Length), 0) == 0 { return }
            let error = Marshal.GetLastPInvokeError()
            Skip.If(error == 95, "The test filesystem does not support POSIX ACLs.")
            throw IOException("Could not install the Linux ACL fixture (errno $error).")
        } finally {
            Marshal.FreeHGlobal(bytes)
            Marshal.FreeCoTaskMem(name)
        }
    }

    @DllImport("libc", EntryPoint: "fsetxattr", SetLastError: true)
    private func SetXattr(fd SafeFileHandle, name nint, value nint, size nuint, flags int32) int32;

    @DllImport("libc", EntryPoint: "fgetxattr", SetLastError: true)
    private func GetXattr(fd SafeFileHandle, name nint, value nint, size nuint) nint;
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
