package Galaxy.Spikes.S5.Keychain

import System
import System.Runtime.InteropServices
import System.Text

public class WindowsCredManagerBackend : IKeychainBackend {
    private const ProbeService string = "intergalactive.galaxy.s5.probe"
    private const ProbeAccount string = "availability-check"

    public prop Name string -> "windows-wincred"

    shared {
        public func FormatTargetName(service string, account string) string {
            // CredMan folds case, so represent both identifiers in a single-case alphabet.
            let utf8 = UTF8Encoding(false, true)
            return "galaxy.v1.${Convert.ToHexString(utf8.GetBytes(service))}.${Convert.ToHexString(utf8.GetBytes(account))}"
        }

        public func DecodeUtf16LeSecretAndClear(buffer []uint8) KeychainResult {
            try {
                if (buffer.Length & 1) != 0 {
                    return KeychainResult.Failed(
                        KeychainStatus.Error,
                        "Windows Credential Manager secret blob has an odd byte length (${buffer.Length}) and is not valid UTF-16LE."
                    )
                }
                return KeychainResult.Found(UnicodeEncoding(false, false, true).GetString(buffer))
            } catch (DecoderFallbackException) {
                return KeychainResult.Failed(
                    KeychainStatus.Error,
                    "Windows Credential Manager secret blob is not valid UTF-16LE."
                )
            } finally {
                Array.Clear(buffer, 0, buffer.Length)
            }
        }

        public func MapWin32Error(errorCode int32, operation string, treatAllAsUnavailable bool, blobByteLength int32) KeychainResult {
            if operation == "put" &&
               blobByteLength > KeychainNativeConstants.CredMaxCredentialBlobSize &&
               (errorCode == KeychainNativeConstants.ErrorBadArguments ||
                errorCode == KeychainNativeConstants.ErrorInvalidParameter ||
                errorCode == KeychainNativeConstants.RpcXBadStubData) {
                let errorName = DescribeOversizedBlobError(errorCode)
                return KeychainResult.SecretTooLarge(
                    "Windows Credential Manager $operation failed with $errorName ($errorCode): " +
                    "UTF-16LE secret blob ($blobByteLength bytes) exceeds CRED_MAX_CREDENTIAL_BLOB_SIZE " +
                    "(${KeychainNativeConstants.CredMaxCredentialBlobSize} bytes).",
                    errorCode
                )
            }
            let detail = "Windows Credential Manager $operation failed with Win32 error $errorCode."
            if treatAllAsUnavailable ||
               errorCode == KeychainNativeConstants.ErrorNoSuchLogonSession ||
               errorCode == KeychainNativeConstants.ErrorAccessDenied ||
               errorCode == KeychainNativeConstants.RpcServerUnavailable ||
               errorCode == KeychainNativeConstants.ErrorServiceNotActive {
                return KeychainResult.Unavailable(detail, errorCode)
            }
            return KeychainResult.Failed(KeychainStatus.Error, detail, errorCode)
        }

        private func DescribeOversizedBlobError(errorCode int32) string {
            if errorCode == KeychainNativeConstants.ErrorBadArguments {
                return "ERROR_BAD_ARGUMENTS"
            }
            if errorCode == KeychainNativeConstants.ErrorInvalidParameter {
                return "ERROR_INVALID_PARAMETER"
            }
            if errorCode == KeychainNativeConstants.RpcXBadStubData {
                return "RPC_X_BAD_STUB_DATA"
            }
            return "WIN32_ERROR"
        }
    }

    public func Probe() KeychainResult {
        if !OperatingSystem.IsWindows() {
            return KeychainResult.Unavailable("Windows Credential Manager backend is only supported on Windows.")
        }

        let targetName = FormatTargetName(ProbeService, ProbeAccount)
        var targetPtr nint = IntPtr.Zero
        var credPtr nint = IntPtr.Zero
        try {
            targetPtr = Marshal.StringToCoTaskMemUni(targetName)
            let ok = WindowsCredNative.CredReadW(
                targetPtr,
                KeychainNativeConstants.CredTypeGeneric,
                0U,
                out credPtr
            )
            if ok != 0 {
                return KeychainResult.Ok("Windows Credential Manager is available.")
            }
            let err = Marshal.GetLastPInvokeError()
            if err == KeychainNativeConstants.ErrorNotFound {
                return KeychainResult.Ok("Windows Credential Manager is available.")
            }
            return MapWin32Error(err, "probe", true, 0)
        } finally {
            if credPtr != IntPtr.Zero {
                WindowsCredNative.CredFree(credPtr)
            }
            if targetPtr != IntPtr.Zero {
                Marshal.FreeCoTaskMem(targetPtr)
            }
        }
    }

    public func Put(service string, account string, secret string) KeychainResult {
        if !OperatingSystem.IsWindows() {
            return KeychainResult.Unavailable("Windows Credential Manager backend is only supported on Windows.")
        }

        let targetName = FormatTargetName(service, account)
        let secretBytes = Encoding.Unicode.GetBytes(secret)
        var targetPtr nint = IntPtr.Zero
        var userPtr nint = IntPtr.Zero
        var blobPtr nint = IntPtr.Zero
        try {
            targetPtr = Marshal.StringToCoTaskMemUni(targetName)
            userPtr = Marshal.StringToCoTaskMemUni(account)
            if secretBytes.Length > 0 {
                blobPtr = Marshal.AllocHGlobal(secretBytes.Length)
                Marshal.Copy(secretBytes, 0, blobPtr, secretBytes.Length)
            }

            var cred = default(Win32CredentialW)
            cred.Flags = 0U
            cred.Type = KeychainNativeConstants.CredTypeGeneric
            cred.TargetName = targetPtr
            cred.Comment = IntPtr.Zero
            cred.CredentialBlobSize = uint32(secretBytes.Length)
            cred.CredentialBlob = blobPtr
            cred.Persist = KeychainNativeConstants.CredPersistLocalMachine
            cred.AttributeCount = 0U
            cred.Attributes = IntPtr.Zero
            cred.TargetAlias = IntPtr.Zero
            cred.UserName = userPtr

            let ok = WindowsCredNative.CredWriteW(ref cred, 0U)
            if ok != 0 {
                return KeychainResult.Ok("Stored secret in Windows Credential Manager (target='$targetName', bytes=${secretBytes.Length}).")
            }
            let err = Marshal.GetLastPInvokeError()
            return MapWin32Error(err, "put", false, secretBytes.Length)
        } finally {
            if blobPtr != IntPtr.Zero {
                for i in 0 ... secretBytes.Length {
                    Marshal.WriteByte(blobPtr, i, uint8(0))
                }
                Marshal.FreeHGlobal(blobPtr)
            }
            Array.Clear(secretBytes, 0, secretBytes.Length)
            if userPtr != IntPtr.Zero {
                Marshal.FreeCoTaskMem(userPtr)
            }
            if targetPtr != IntPtr.Zero {
                Marshal.FreeCoTaskMem(targetPtr)
            }
        }
    }

    public func Get(service string, account string) KeychainResult {
        if !OperatingSystem.IsWindows() {
            return KeychainResult.Unavailable("Windows Credential Manager backend is only supported on Windows.")
        }

        let targetName = FormatTargetName(service, account)
        var targetPtr nint = IntPtr.Zero
        var credPtr nint = IntPtr.Zero
        try {
            targetPtr = Marshal.StringToCoTaskMemUni(targetName)
            let ok = WindowsCredNative.CredReadW(
                targetPtr,
                KeychainNativeConstants.CredTypeGeneric,
                0U,
                out credPtr
            )
            if ok == 0 {
                let err = Marshal.GetLastPInvokeError()
                if err == KeychainNativeConstants.ErrorNotFound {
                    return KeychainResult.NotFound("No credential found in Windows Credential Manager for target='$targetName'.")
                }
                return MapWin32Error(err, "get", false, 0)
            }

            if credPtr == IntPtr.Zero {
                return KeychainResult.Failed(KeychainStatus.Error, "CredReadW succeeded but returned NULL credential pointer.")
            }

            // Read CredentialBlobSize and CredentialBlob using verified Win32CredentialW ABI offsets
            // without reflection or Marshal.PtrToStructure (AOT-safe).
            let blobSizeOffset = if IntPtr.Size == 8 { 32 } else { 24 }
            let blobPtrOffset = if IntPtr.Size == 8 { 40 } else { 28 }
            let blobSize = Marshal.ReadInt32(credPtr, blobSizeOffset)
            let blobPtr = Marshal.ReadIntPtr(credPtr, blobPtrOffset)
            if blobSize < 0 {
                return KeychainResult.Failed(KeychainStatus.Error, "Windows Credential Manager returned a negative credential blob size ($blobSize).")
            }
            if blobSize == 0 {
                return KeychainResult.Found("")
            }
            if blobPtr == IntPtr.Zero {
                return KeychainResult.Failed(KeychainStatus.Error, "Windows Credential Manager returned NULL credential blob pointer for non-empty size ($blobSize).")
            }
            if (blobSize & 1) != 0 {
                return KeychainResult.Failed(
                    KeychainStatus.Error,
                    "Windows Credential Manager secret blob has an odd byte length ($blobSize) and is not valid UTF-16LE."
                )
            }

            let buffer = [blobSize]uint8
            var copied = false
            try {
                Marshal.Copy(blobPtr, buffer, 0, blobSize)
                copied = true
            } finally {
                if !copied {
                    Array.Clear(buffer, 0, buffer.Length)
                }
            }
            return DecodeUtf16LeSecretAndClear(buffer)
        } finally {
            if credPtr != IntPtr.Zero {
                WindowsCredNative.CredFree(credPtr)
            }
            if targetPtr != IntPtr.Zero {
                Marshal.FreeCoTaskMem(targetPtr)
            }
        }
    }

    public func Delete(service string, account string) KeychainResult {
        if !OperatingSystem.IsWindows() {
            return KeychainResult.Unavailable("Windows Credential Manager backend is only supported on Windows.")
        }

        let targetName = FormatTargetName(service, account)
        var targetPtr nint = IntPtr.Zero
        try {
            targetPtr = Marshal.StringToCoTaskMemUni(targetName)
            let ok = WindowsCredNative.CredDeleteW(
                targetPtr,
                KeychainNativeConstants.CredTypeGeneric,
                0U
            )
            if ok != 0 {
                return KeychainResult.Ok("Deleted credential from Windows Credential Manager (target='$targetName').")
            }
            let err = Marshal.GetLastPInvokeError()
            if err == KeychainNativeConstants.ErrorNotFound {
                return KeychainResult.NotFound("No credential found to delete in Windows Credential Manager for target='$targetName'.")
            }
            return MapWin32Error(err, "delete", false, 0)
        } finally {
            if targetPtr != IntPtr.Zero {
                Marshal.FreeCoTaskMem(targetPtr)
            }
        }
    }
}

internal shared class WindowsCredNative {
    @DllImport("advapi32.dll", EntryPoint: "CredWriteW", SetLastError: true)
    internal func CredWriteW(ref credential Win32CredentialW, flags uint32) int32;

    @DllImport("advapi32.dll", EntryPoint: "CredReadW", SetLastError: true)
    internal func CredReadW(
        targetName nint,
        type uint32,
        flags uint32,
        out credential nint
    ) int32;

    @DllImport("advapi32.dll", EntryPoint: "CredDeleteW", SetLastError: true)
    internal func CredDeleteW(targetName nint, type uint32, flags uint32) int32;

    @DllImport("advapi32.dll", EntryPoint: "CredFree")
    internal func CredFree(buffer nint);
}
