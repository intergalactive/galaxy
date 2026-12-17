package Galaxy.Spikes.S5.Tests

import Galaxy.Spikes.S5.Keychain
import Galaxy.Testing.Common
import System
import System.Collections.Generic
import System.IO
import System.Reflection
import System.Runtime.CompilerServices
import System.Runtime.InteropServices
import System.Text
import System.Threading.Tasks
import Xunit

@Collection("SpikeS5Keychain")
public class AbiLayoutTests {
    private let fixture KeychainBinaryFixture

    public init(fixture KeychainBinaryFixture) {
        this.fixture = fixture
    }

    @Fact
    public func Win32CredentialW_MatchesNativeAbiSizeAndFieldOffsets() {
        let expectedSize = if IntPtr.Size == 8 { 80 } else { 52 }
        Assert.Equal(expectedSize, Marshal.SizeOf[Win32CredentialW]())
        Assert.Equal(expectedSize, Unsafe.SizeOf[Win32CredentialW]())
        Assert.Equal(8, Marshal.SizeOf[Win32FileTime]())

        if IntPtr.Size == 8 {
            Assert.Equal(nint(0), Marshal.OffsetOf[Win32CredentialW]("Flags"))
            Assert.Equal(nint(4), Marshal.OffsetOf[Win32CredentialW]("Type"))
            Assert.Equal(nint(8), Marshal.OffsetOf[Win32CredentialW]("TargetName"))
            Assert.Equal(nint(16), Marshal.OffsetOf[Win32CredentialW]("Comment"))
            Assert.Equal(nint(24), Marshal.OffsetOf[Win32CredentialW]("LastWritten"))
            Assert.Equal(nint(32), Marshal.OffsetOf[Win32CredentialW]("CredentialBlobSize"))
            Assert.Equal(nint(40), Marshal.OffsetOf[Win32CredentialW]("CredentialBlob"))
            Assert.Equal(nint(48), Marshal.OffsetOf[Win32CredentialW]("Persist"))
            Assert.Equal(nint(52), Marshal.OffsetOf[Win32CredentialW]("AttributeCount"))
            Assert.Equal(nint(56), Marshal.OffsetOf[Win32CredentialW]("Attributes"))
            Assert.Equal(nint(64), Marshal.OffsetOf[Win32CredentialW]("TargetAlias"))
            Assert.Equal(nint(72), Marshal.OffsetOf[Win32CredentialW]("UserName"))
        } else {
            Assert.Equal(nint(24), Marshal.OffsetOf[Win32CredentialW]("CredentialBlobSize"))
            Assert.Equal(nint(28), Marshal.OffsetOf[Win32CredentialW]("CredentialBlob"))
        }
    }

    @Fact
    public func LibSecretSchemaAndGLibError_MatchNativeAbiSizesAndOffsets() {
        let expectedAttrSize = if IntPtr.Size == 8 { 16 } else { 8 }
        let expectedSchemaSize = if IntPtr.Size == 8 { 592 } else { 296 }
        let expectedGErrorSize = if IntPtr.Size == 8 { 16 } else { 12 }

        Assert.Equal(expectedAttrSize, Marshal.SizeOf[SecretSchemaAttribute]())
        Assert.Equal(expectedAttrSize, Unsafe.SizeOf[SecretSchemaAttribute]())
        Assert.Equal(expectedAttrSize * 32, Marshal.SizeOf[SecretSchemaAttributeArray32]())

        Assert.Equal(expectedSchemaSize, Marshal.SizeOf[SecretSchema]())
        Assert.Equal(expectedSchemaSize, Unsafe.SizeOf[SecretSchema]())

        Assert.Equal(expectedGErrorSize, Marshal.SizeOf[GLibError]())
        Assert.Equal(expectedGErrorSize, Unsafe.SizeOf[GLibError]())

        Assert.Equal(nint(0), Marshal.OffsetOf[GLibError]("Domain"))
        Assert.Equal(nint(4), Marshal.OffsetOf[GLibError]("Code"))
        Assert.Equal(nint(8), Marshal.OffsetOf[GLibError]("Message"))

        if IntPtr.Size == 8 {
            Assert.Equal(nint(0), Marshal.OffsetOf[SecretSchemaAttribute]("Name"))
            Assert.Equal(nint(8), Marshal.OffsetOf[SecretSchemaAttribute]("Type"))

            Assert.Equal(nint(0), Marshal.OffsetOf[SecretSchema]("Name"))
            Assert.Equal(nint(8), Marshal.OffsetOf[SecretSchema]("Flags"))
            Assert.Equal(nint(16), Marshal.OffsetOf[SecretSchema]("Attributes"))
            Assert.Equal(nint(528), Marshal.OffsetOf[SecretSchema]("Reserved"))
            Assert.Equal(nint(536), Marshal.OffsetOf[SecretSchema]("Reserved1"))
            Assert.Equal(nint(584), Marshal.OffsetOf[SecretSchema]("Reserved7"))
        }
    }

    @Fact
    public func LibSecret_AlreadyExistsIsAnOperationErrorNotAnUnavailableSession() {
        Assert.Equal(KeychainStatus.Error, LinuxLibSecretBackend.ClassifyGError("secret-error", 4, "Item already exists", false))
        Assert.Equal(KeychainStatus.Error, LinuxLibSecretBackend.ClassifyGError("secret-error", 4, "org.freedesktop.secrets conflict", false))
        Assert.Equal(KeychainStatus.Unavailable, LinuxLibSecretBackend.ClassifyGError("secret-error", 2, "", false))
        Assert.Equal(KeychainStatus.Unavailable, LinuxLibSecretBackend.ClassifyGError("g-io-error-quark", 4, "", false))
    }

    @Fact
    public func MacOsSecretDecoder_RejectsMalformedUtf8AndClearsBothBuffers() {
        let malformed = []uint8{uint8(65), uint8(0xFF), uint8(66)}
        let failed = MacOsSecurityBackend.DecodeUtf8SecretAndClear(malformed)
        Assert.Equal(KeychainStatus.Error, failed.Status)
        Assert.Null(failed.Secret)
        Assert.Equal([malformed.Length]uint8, malformed)

        let valid = Encoding.UTF8.GetBytes(S5TestSecrets.Utf8Secret)
        let found = MacOsSecurityBackend.DecodeUtf8SecretAndClear(valid)
        Assert.Equal(KeychainStatus.Success, found.Status)
        Assert.Equal(S5TestSecrets.Utf8Secret, found.Secret)
        Assert.Equal([valid.Length]uint8, valid)
    }

    @Fact
    public func LibSecretDecoder_RejectsMalformedUtf8AndClearsBothBuffers() {
        let malformed = []uint8{uint8(65), uint8(0xFF), uint8(66)}
        let failed = LinuxLibSecretBackend.DecodeUtf8SecretAndClear(malformed)
        Assert.Equal(KeychainStatus.Error, failed.Status)
        Assert.Null(failed.Secret)
        Assert.Equal([malformed.Length]uint8, malformed)

        let valid = Encoding.UTF8.GetBytes(S5TestSecrets.Utf8Secret)
        let found = LinuxLibSecretBackend.DecodeUtf8SecretAndClear(valid)
        Assert.Equal(KeychainStatus.Success, found.Status)
        Assert.Equal(S5TestSecrets.Utf8Secret, found.Secret)
        Assert.Equal([valid.Length]uint8, valid)
    }

    @Fact
    public func LibSecretMatchClassification_DistinguishesLockedFromMissingOnGetAndPostClearDelete() {
        // Get returning NULL with a locked match -> Unavailable (not NotFound).
        let lockedGet = LinuxLibSecretBackend.ClassifyEmptyLookupResult(true, true, "svc", "acct")
        Assert.Equal(KeychainStatus.Unavailable, lockedGet.Status)

        let missingGet = LinuxLibSecretBackend.ClassifyEmptyLookupResult(false, false, "svc", "acct")
        Assert.Equal(KeychainStatus.NotFound, missingGet.Status)

        let unreadableGet = LinuxLibSecretBackend.ClassifyEmptyLookupResult(true, false, "svc", "acct")
        Assert.Equal(KeychainStatus.Error, unreadableGet.Status)

        // Delete returning TRUE (unlocked items cleared) while a locked match still remains -> Unavailable.
        let clearedWithLockedRemaining = LinuxLibSecretBackend.ClassifyPostClearResult(true, true, true, "svc", "acct")
        Assert.Equal(KeychainStatus.Unavailable, clearedWithLockedRemaining.Status)

        let clearedCompletely = LinuxLibSecretBackend.ClassifyPostClearResult(true, false, false, "svc", "acct")
        Assert.Equal(KeychainStatus.Success, clearedCompletely.Status)

        let unclearedLocked = LinuxLibSecretBackend.ClassifyPostClearResult(false, true, true, "svc", "acct")
        Assert.Equal(KeychainStatus.Unavailable, unclearedLocked.Status)

        let unclearedMissing = LinuxLibSecretBackend.ClassifyPostClearResult(false, false, false, "svc", "acct")
        Assert.Equal(KeychainStatus.NotFound, unclearedMissing.Status)

        let unclearedUnexpected = LinuxLibSecretBackend.ClassifyPostClearResult(false, true, false, "svc", "acct")
        Assert.Equal(KeychainStatus.Error, unclearedUnexpected.Status)
    }

    @Fact
    public func WinCredSecretDecoder_RejectsOddLengthAndUnpairedSurrogatesAndClearsBuffers() {
        // Odd byte length (3 bytes) must fail with Error and clear the buffer.
        let oddLength = []uint8{uint8(0x41), uint8(0x00), uint8(0x42)}
        let oddResult = WindowsCredManagerBackend.DecodeUtf16LeSecretAndClear(oddLength)
        Assert.Equal(KeychainStatus.Error, oddResult.Status)
        Assert.Null(oddResult.Secret)
        Assert.Equal([oddLength.Length]uint8, oddLength)

        // Unpaired high surrogate (U+D800 in UTF-16LE: 0x00, 0xD8).
        let unpairedHigh = []uint8{uint8(0x41), uint8(0x00), uint8(0x00), uint8(0xD8)}
        let highResult = WindowsCredManagerBackend.DecodeUtf16LeSecretAndClear(unpairedHigh)
        Assert.Equal(KeychainStatus.Error, highResult.Status)
        Assert.Null(highResult.Secret)
        Assert.Equal([unpairedHigh.Length]uint8, unpairedHigh)

        // Unpaired low surrogate (U+DC00 in UTF-16LE: 0x00, 0xDC).
        let unpairedLow = []uint8{uint8(0x00), uint8(0xDC), uint8(0x42), uint8(0x00)}
        let lowResult = WindowsCredManagerBackend.DecodeUtf16LeSecretAndClear(unpairedLow)
        Assert.Equal(KeychainStatus.Error, lowResult.Status)
        Assert.Null(lowResult.Secret)
        Assert.Equal([unpairedLow.Length]uint8, unpairedLow)

        // Reversed surrogate pair (U+DC00 followed by U+D800).
        let reversedPair = []uint8{uint8(0x00), uint8(0xDC), uint8(0x00), uint8(0xD8)}
        let reversedResult = WindowsCredManagerBackend.DecodeUtf16LeSecretAndClear(reversedPair)
        Assert.Equal(KeychainStatus.Error, reversedResult.Status)
        Assert.Null(reversedResult.Secret)
        Assert.Equal([reversedPair.Length]uint8, reversedPair)

        // Valid UTF-16LE including supplementary-plane surrogate pairs (emoji) succeeds and clears buffer.
        let valid = UnicodeEncoding(false, false, true).GetBytes(S5TestSecrets.Utf8Secret)
        let found = WindowsCredManagerBackend.DecodeUtf16LeSecretAndClear(valid)
        Assert.Equal(KeychainStatus.Success, found.Status)
        Assert.Equal(S5TestSecrets.Utf8Secret, found.Secret)
        Assert.Equal([valid.Length]uint8, valid)
    }

    @Fact
    public func WinCredTargetName_EncodesUtf8WithoutCaseInsensitiveCollisions() {
        Assert.Equal("galaxy.v1.67616C6178792E74657374.616C696365", WindowsCredManagerBackend.FormatTargetName("galaxy.test", "alice"))
        Assert.Equal("galaxy.v1.C3A9.F09F9491", WindowsCredManagerBackend.FormatTargetName("é", "🔑"))

        let lower = WindowsCredManagerBackend.FormatTargetName("svc", "alice")
        Assert.False(string.Equals(lower, WindowsCredManagerBackend.FormatTargetName("svc", "Alice"), StringComparison.OrdinalIgnoreCase))
        Assert.False(string.Equals(lower, WindowsCredManagerBackend.FormatTargetName("Svc", "alice"), StringComparison.OrdinalIgnoreCase))
        Assert.False(string.Equals(
            WindowsCredManagerBackend.FormatTargetName("example.com", "alice"),
            WindowsCredManagerBackend.FormatTargetName("com", "alice.example"),
            StringComparison.OrdinalIgnoreCase
        ))

        // Verify injectivity across strings containing ':', '.', '/', digits, and Unicode/emoji.
        let distinctPairs = [](string, string){
            ("a:b", "c"),
            ("a", "b:c"),
            ("a:1:b", "c"),
            ("a", "1:b:c"),
            ("svc/sub", "user"),
            ("svc", "sub/user"),
            ("svc.a:b/c", "user.d:e/f"),
            ("svc.a:b", "c/user.d:e/f"),
            ("服务.例", "用户🔑"),
            ("例", "用户🔑.服务"),
            ("café:1", "λ/π"),
            ("café", "1:λ/π")
        }
        let encoded = HashSet[string](StringComparer.OrdinalIgnoreCase)
        for pair in distinctPairs {
            let target = WindowsCredManagerBackend.FormatTargetName(pair.Item1, pair.Item2)
            Assert.True(encoded.Add(target), "Collision detected for (${pair.Item1}, ${pair.Item2}) -> '$target'")
        }
    }

    @Fact
    public func WinCredMapWin32Error_MapsOversizedBlobErrorCodesOnlyForOversizedPut() {
        let oversizedCases = [](int32, string){
            (KeychainNativeConstants.ErrorBadArguments, "ERROR_BAD_ARGUMENTS"),
            (KeychainNativeConstants.ErrorInvalidParameter, "ERROR_INVALID_PARAMETER"),
            (KeychainNativeConstants.RpcXBadStubData, "RPC_X_BAD_STUB_DATA")
        }
        for entry in oversizedCases {
            let res = WindowsCredManagerBackend.MapWin32Error(entry.Item1, "put", false, 8192)
            Assert.Equal(KeychainStatus.SecretTooLarge, res.Status)
            Assert.Equal(entry.Item1, res.NativeErrorCode)
            Assert.Contains(entry.Item2, res.Message, StringComparison.Ordinal)
            Assert.Contains("2560", res.Message, StringComparison.Ordinal)

            let atLimit = WindowsCredManagerBackend.MapWin32Error(
                entry.Item1,
                "put",
                false,
                KeychainNativeConstants.CredMaxCredentialBlobSize
            )
            Assert.Equal(KeychainStatus.Error, atLimit.Status)
            Assert.Equal(entry.Item1, atLimit.NativeErrorCode)

            let nonPut = WindowsCredManagerBackend.MapWin32Error(entry.Item1, "get", false, 8192)
            Assert.Equal(KeychainStatus.Error, nonPut.Status)
            Assert.Equal(entry.Item1, nonPut.NativeErrorCode)
        }
    }

    @Fact
    public async func SpikeS5Keychain_EnforcesProductAnalyzersAndPublishesNativeAotWithZeroWarnings() Task {
        // 1. Assembly declares IsTrimmable=True and IsAotCompatible=True.
        let asm = typeof(KeychainClient).Assembly
        Assert.Equal("True", FindAssemblyMetadata(asm, "IsTrimmable"))
        Assert.Equal("True", FindAssemblyMetadata(asm, "IsAotCompatible"))

        // 2. MSBuild evaluates all product analyzer properties to expected values.
        let propOptions = ChildProcessOptions(RepoPaths.ResolveDotnetPath())
        propOptions.WorkingDirectory = fixture.RepoRoot
        propOptions.EnvironmentVariables["MSBUILDDISABLENODEREUSE"] = "1"
        propOptions.Arguments.Add("msbuild")
        propOptions.Arguments.Add(fixture.SpikeProjectPath)
        propOptions.Arguments.Add("-nr:false")
        propOptions.Arguments.Add("--nologo")
        propOptions.Arguments.Add("-getProperty:IsAotCompatible,IsTrimmable,EnableTrimAnalyzer,EnableAotAnalyzer,EnableSingleFileAnalyzer,JsonSerializerIsReflectionEnabledByDefault")

        let propResult = await ChildProcessRunner.RunAsync(propOptions)
        Assert.True(propResult.ExitCode == 0, propResult.StdoutUtf8 + "\n" + propResult.StderrUtf8)
        Assert.Contains("\"IsAotCompatible\": \"true\"", propResult.StdoutUtf8, StringComparison.Ordinal)
        Assert.Contains("\"IsTrimmable\": \"true\"", propResult.StdoutUtf8, StringComparison.Ordinal)
        Assert.Contains("\"JsonSerializerIsReflectionEnabledByDefault\": \"false\"", propResult.StdoutUtf8, StringComparison.Ordinal)

        // 3. Shared fixture builds JIT + NativeAOT (PublishAot=true) and asserts 0 IL2xxx/IL3xxx warnings.
        let binaries = await fixture.EnsureBuiltAsync()
        Assert.True(File.Exists(binaries.JitDllPath))
        Assert.True(File.Exists(binaries.NativeAotExePath))
    }

    private func FindAssemblyMetadata(assembly Assembly, key string) string? {
        for attr in assembly.GetCustomAttributes[AssemblyMetadataAttribute]() {
            if attr.Key == key {
                return attr.Value
            }
        }
        return nil
    }
}
