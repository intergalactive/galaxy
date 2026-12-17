package Galaxy.Spikes.S5.Keychain

import System
import System.IO
import System.Runtime.InteropServices
import System.Text

internal shared class MacOsSecurityRuntime {
    private let initGate object = Object()
    private var initialized bool = false
    private var loaded bool = false
    private var loadError string = ""

    internal var KSecClass nint = IntPtr.Zero
    internal var KSecClassGenericPassword nint = IntPtr.Zero
    internal var KSecAttrService nint = IntPtr.Zero
    internal var KSecAttrAccount nint = IntPtr.Zero
    internal var KSecValueData nint = IntPtr.Zero
    internal var KSecReturnData nint = IntPtr.Zero
    internal var KSecMatchLimit nint = IntPtr.Zero
    internal var KSecMatchLimitOne nint = IntPtr.Zero
    internal var KCfBooleanTrue nint = IntPtr.Zero
    internal var KCfTypeDictionaryKeyCallBacks nint = IntPtr.Zero
    internal var KCfTypeDictionaryValueCallBacks nint = IntPtr.Zero
    internal var HasKeychainStatusApis bool = false
    internal var HasUserInteractionApis bool = false

    internal func EnsureLoaded() KeychainResult? {
        lock initGate {
            if !initialized {
                initialized = true
                loaded = TryInitializeNativeLocked()
            }
            if !loaded {
                return KeychainResult.Unavailable(loadError)
            }
        }
        return nil
    }

    private func TryInitializeNativeLocked() bool {
        var secHandle nint = IntPtr.Zero
        var cfHandle nint = IntPtr.Zero
        var succeeded = false

        try {
            if !NativeLibrary.TryLoad(KeychainNativeConstants.MacOsSecurityLibraryPath, out secHandle) {
                loadError = "macOS Security framework could not be loaded."
                return false
            }
            if !NativeLibrary.TryLoad(KeychainNativeConstants.MacOsCoreFoundationLibraryPath, out cfHandle) {
                loadError = "macOS CoreFoundation framework could not be loaded."
                return false
            }

            // Exported CFStringRef / CFBooleanRef globals store a pointer value at the symbol address.
            if !TryReadPointerExport(secHandle, "kSecClass", out let secClass) ||
               !TryReadPointerExport(secHandle, "kSecClassGenericPassword", out let secClassGeneric) ||
               !TryReadPointerExport(secHandle, "kSecAttrService", out let secAttrService) ||
               !TryReadPointerExport(secHandle, "kSecAttrAccount", out let secAttrAccount) ||
               !TryReadPointerExport(secHandle, "kSecValueData", out let secValueData) ||
               !TryReadPointerExport(secHandle, "kSecReturnData", out let secReturnData) ||
               !TryReadPointerExport(secHandle, "kSecMatchLimit", out let secMatchLimit) ||
               !TryReadPointerExport(secHandle, "kSecMatchLimitOne", out let secMatchLimitOne) ||
               !TryReadPointerExport(cfHandle, "kCFBooleanTrue", out let cfBooleanTrue) {
                loadError = "macOS Security/CoreFoundation required symbol exports could not be resolved."
                return false
            }

            // Exported CFDictionaryKeyCallBacks / CFDictionaryValueCallBacks are struct globals;
            // their symbol addresses ARE the struct pointers (do NOT dereference).
            if !NativeLibrary.TryGetExport(cfHandle, "kCFTypeDictionaryKeyCallBacks", out let keyCallbacks) ||
               !NativeLibrary.TryGetExport(cfHandle, "kCFTypeDictionaryValueCallBacks", out let valCallbacks) {
                loadError = "macOS CoreFoundation dictionary callback symbols could not be resolved."
                return false
            }

            NativeLibraryResolver.RegisterHandle(KeychainNativeConstants.MacOsSecurityLibraryPath, secHandle)
            NativeLibraryResolver.RegisterHandle(KeychainNativeConstants.MacOsCoreFoundationLibraryPath, cfHandle)

            KSecClass = secClass
            KSecClassGenericPassword = secClassGeneric
            KSecAttrService = secAttrService
            KSecAttrAccount = secAttrAccount
            KSecValueData = secValueData
            KSecReturnData = secReturnData
            KSecMatchLimit = secMatchLimit
            KSecMatchLimitOne = secMatchLimitOne
            KCfBooleanTrue = cfBooleanTrue
            KCfTypeDictionaryKeyCallBacks = keyCallbacks
            KCfTypeDictionaryValueCallBacks = valCallbacks

            HasKeychainStatusApis =
                NativeLibrary.TryGetExport(secHandle, "SecKeychainCopyDefault", out _) &&
                NativeLibrary.TryGetExport(secHandle, "SecKeychainGetStatus", out _)

            HasUserInteractionApis =
                NativeLibrary.TryGetExport(secHandle, "SecKeychainGetUserInteractionAllowed", out _) &&
                NativeLibrary.TryGetExport(secHandle, "SecKeychainSetUserInteractionAllowed", out _)

            succeeded = true
            return true
        } finally {
            if !succeeded {
                if cfHandle != IntPtr.Zero {
                    NativeLibrary.Free(cfHandle)
                }
                if secHandle != IntPtr.Zero {
                    NativeLibrary.Free(secHandle)
                }
            }
        }
    }

    private func TryReadPointerExport(handle nint, symbolName string, out value nint) bool {
        if !NativeLibrary.TryGetExport(handle, symbolName, out let symbolAddr) || symbolAddr == IntPtr.Zero {
            value = IntPtr.Zero
            return false
        }
        value = Marshal.ReadIntPtr(symbolAddr)
        return value != IntPtr.Zero
    }
}

public class MacOsSecurityBackend : IKeychainBackend {
    private const ProbeService string = "intergalactive.galaxy.s5.probe"
    private const ProbeAccount string = "availability-check"

    public prop Name string -> "macos-security"

    shared {
        public func DecodeUtf8SecretAndClear(buffer []uint8) KeychainResult {
            try {
                return KeychainResult.Found(UTF8Encoding(false, true).GetString(buffer))
            } catch (DecoderFallbackException) {
                return KeychainResult.Failed(KeychainStatus.Error, "macOS keychain secret is not valid UTF-8.")
            } finally {
                Array.Clear(buffer, 0, buffer.Length)
            }
        }
    }

    public func Probe() KeychainResult {
        return ExecuteNonInteractive(() -> {
            let query = CreateBaseQuery(ProbeService, ProbeAccount, true)
            if query == IntPtr.Zero {
                return KeychainResult.Unavailable("macOS CoreFoundation failed to create probe query dictionary.")
            }
            var resultPtr nint = IntPtr.Zero
            try {
                let status = MacOsSecurityNative.SecItemCopyMatching(query, out resultPtr)
                if status == KeychainNativeConstants.ErrSecSuccess || status == KeychainNativeConstants.ErrSecItemNotFound {
                    return KeychainResult.Ok("macOS Security framework keychain is available.")
                }
                return MapOsStatus(status, "probe", true)
            } finally {
                ReleaseCf(resultPtr)
                ReleaseCf(query)
            }
        })
    }

    public func Put(service string, account string, secret string) KeychainResult {
        return ExecuteNonInteractive(() -> {
            let secretBytes = Encoding.UTF8.GetBytes(secret)
            var dataRef nint = IntPtr.Zero
            var addDict nint = IntPtr.Zero
            var updateQuery nint = IntPtr.Zero
            var updateAttrs nint = IntPtr.Zero
            try {
                dataRef = CreateCfData(secretBytes)
                if dataRef == IntPtr.Zero {
                    return KeychainResult.Failed(KeychainStatus.Error, "CFDataCreate returned NULL.")
                }

                addDict = CreateBaseQuery(service, account, false)
                if addDict == IntPtr.Zero {
                    return KeychainResult.Failed(KeychainStatus.Error, "CFDictionaryCreateMutable returned NULL.")
                }
                MacOsCoreFoundationNative.DictionarySetValue(addDict, MacOsSecurityRuntime.KSecValueData, dataRef)

                var status = MacOsSecurityNative.SecItemAdd(addDict, IntPtr.Zero)
                if status == KeychainNativeConstants.ErrSecDuplicateItem {
                    updateQuery = CreateBaseQuery(service, account, false)
                    updateAttrs = CreateMutableDict(1)
                    if updateQuery == IntPtr.Zero || updateAttrs == IntPtr.Zero {
                        return KeychainResult.Failed(KeychainStatus.Error, "CFDictionaryCreateMutable returned NULL during update.")
                    }
                    MacOsCoreFoundationNative.DictionarySetValue(updateAttrs, MacOsSecurityRuntime.KSecValueData, dataRef)
                    status = MacOsSecurityNative.SecItemUpdate(updateQuery, updateAttrs)
                }

                if status == KeychainNativeConstants.ErrSecSuccess {
                    return KeychainResult.Ok("Stored secret in macOS keychain.")
                }
                return MapOsStatus(status, "put", false)
            } finally {
                Array.Clear(secretBytes, 0, secretBytes.Length)
                ReleaseCf(updateAttrs)
                ReleaseCf(updateQuery)
                ReleaseCf(addDict)
                ReleaseCf(dataRef)
            }
        })
    }

    public func Get(service string, account string) KeychainResult {
        return ExecuteNonInteractive(() -> {
            let query = CreateBaseQuery(service, account, true)
            if query == IntPtr.Zero {
                return KeychainResult.Failed(KeychainStatus.Error, "CFDictionaryCreateMutable returned NULL.")
            }
            var resultPtr nint = IntPtr.Zero
            try {
                let status = MacOsSecurityNative.SecItemCopyMatching(query, out resultPtr)
                if status == KeychainNativeConstants.ErrSecItemNotFound {
                    return KeychainResult.NotFound("No secret found in macOS keychain for service='$service', account='$account'.")
                }
                if status != KeychainNativeConstants.ErrSecSuccess {
                    return MapOsStatus(status, "get", false)
                }
                if resultPtr == IntPtr.Zero {
                    return KeychainResult.Found("")
                }
                let length = int32(MacOsCoreFoundationNative.DataGetLength(resultPtr))
                if length <= 0 {
                    return KeychainResult.Found("")
                }
                let bytePtr = MacOsCoreFoundationNative.DataGetBytePtr(resultPtr)
                if bytePtr == IntPtr.Zero {
                    return KeychainResult.Failed(KeychainStatus.Error, "CFDataGetBytePtr returned NULL for non-empty secret.")
                }
                let buffer = [length]uint8
                Marshal.Copy(bytePtr, buffer, 0, length)
                return DecodeUtf8SecretAndClear(buffer)
            } finally {
                ReleaseCf(resultPtr)
                ReleaseCf(query)
            }
        })
    }

    public func Delete(service string, account string) KeychainResult {
        return ExecuteNonInteractive(() -> {
            let query = CreateBaseQuery(service, account, false)
            if query == IntPtr.Zero {
                return KeychainResult.Failed(KeychainStatus.Error, "CFDictionaryCreateMutable returned NULL.")
            }
            try {
                let status = MacOsSecurityNative.SecItemDelete(query)
                if status == KeychainNativeConstants.ErrSecItemNotFound {
                    return KeychainResult.NotFound("No secret matched for deletion in macOS keychain for service='$service', account='$account'.")
                }
                if status != KeychainNativeConstants.ErrSecSuccess {
                    return MapOsStatus(status, "delete", false)
                }
                return KeychainResult.Ok("Deleted secret from macOS keychain.")
            } finally {
                ReleaseCf(query)
            }
        })
    }

    private func ExecuteNonInteractive(operation Func[KeychainResult]) KeychainResult {
        if !OperatingSystem.IsMacOS() {
            return KeychainResult.Unavailable("macOS Security backend is only supported on macOS.")
        }

        if let homeUnavailable = CheckHomeKeychainPresence() {
            return homeUnavailable
        }

        if let loadUnavailable = MacOsSecurityRuntime.EnsureLoaded() {
            return loadUnavailable
        }

        var shouldRestoreInteraction = false
        var previousInteractionAllowed uint8 = uint8(1)
        if MacOsSecurityRuntime.HasUserInteractionApis {
            if MacOsSecurityNative.SecKeychainGetUserInteractionAllowed(out previousInteractionAllowed) == KeychainNativeConstants.ErrSecSuccess {
                let _ = MacOsSecurityNative.SecKeychainSetUserInteractionAllowed(uint8(0))
                shouldRestoreInteraction = true
            }
        }

        try {
            if MacOsSecurityRuntime.HasKeychainStatusApis {
                var defaultKeychain nint = IntPtr.Zero
                let copyStatus = MacOsSecurityNative.SecKeychainCopyDefault(out defaultKeychain)
                try {
                    if copyStatus != KeychainNativeConstants.ErrSecSuccess || defaultKeychain == IntPtr.Zero {
                        return KeychainResult.Unavailable(
                            "macOS keychain unavailable: no default keychain available (OSStatus=$copyStatus).",
                            copyStatus
                        )
                    }
                    var kcStatus uint32 = 0U
                    let statusRc = MacOsSecurityNative.SecKeychainGetStatus(defaultKeychain, out kcStatus)
                    if statusRc == KeychainNativeConstants.ErrSecSuccess &&
                       (kcStatus & KeychainNativeConstants.SecUnlockStateStatus) == 0U {
                        return KeychainResult.Unavailable(
                            "macOS keychain unavailable: default keychain is locked (status=0x${kcStatus:X}).",
                            KeychainNativeConstants.ErrSecInteractionNotAllowed
                        )
                    }
                } finally {
                    ReleaseCf(defaultKeychain)
                }
            }

            return operation()
        } finally {
            if shouldRestoreInteraction {
                let _ = MacOsSecurityNative.SecKeychainSetUserInteractionAllowed(previousInteractionAllowed)
            }
        }
    }

    private func CheckHomeKeychainPresence() KeychainResult? {
        let home = Environment.GetEnvironmentVariable("HOME")
        if home == nil || string.IsNullOrWhiteSpace(home) || !Directory.Exists(home) {
            return KeychainResult.Unavailable(
                "macOS keychain unavailable: HOME is unset or does not point to an existing directory."
            )
        }

        let keychainsDir = Path.Combine(home, "Library", "Keychains")
        var hasKeychainFile = false
        if Directory.Exists(keychainsDir) {
            try {
                for file in Directory.EnumerateFiles(keychainsDir) {
                    if file.EndsWith(".keychain-db", StringComparison.OrdinalIgnoreCase) ||
                       file.EndsWith(".keychain", StringComparison.OrdinalIgnoreCase) {
                        hasKeychainFile = true
                        break
                    }
                }
            } catch (Exception) { }
        }

        let securityPlist = Path.Combine(home, "Library", "Preferences", "com.apple.security.plist")
        if !hasKeychainFile && !File.Exists(securityPlist) {
            return KeychainResult.Unavailable(
                "macOS keychain unavailable: no keychain database or security preferences found under HOME '$home'."
            )
        }

        return nil
    }

    private func CreateMutableDict(capacity int32) nint {
        return MacOsCoreFoundationNative.DictionaryCreateMutable(
            IntPtr.Zero,
            nint(capacity),
            MacOsSecurityRuntime.KCfTypeDictionaryKeyCallBacks,
            MacOsSecurityRuntime.KCfTypeDictionaryValueCallBacks
        )
    }

    private func CreateBaseQuery(service string, account string, returnSingleData bool) nint {
        let dict = CreateMutableDict(8)
        if dict == IntPtr.Zero {
            return IntPtr.Zero
        }
        var svcRef nint = IntPtr.Zero
        var acctRef nint = IntPtr.Zero
        try {
            svcRef = CreateCfString(service)
            acctRef = CreateCfString(account)
            if svcRef == IntPtr.Zero || acctRef == IntPtr.Zero {
                ReleaseCf(dict)
                return IntPtr.Zero
            }
            MacOsCoreFoundationNative.DictionarySetValue(dict, MacOsSecurityRuntime.KSecClass, MacOsSecurityRuntime.KSecClassGenericPassword)
            MacOsCoreFoundationNative.DictionarySetValue(dict, MacOsSecurityRuntime.KSecAttrService, svcRef)
            MacOsCoreFoundationNative.DictionarySetValue(dict, MacOsSecurityRuntime.KSecAttrAccount, acctRef)
            if returnSingleData {
                MacOsCoreFoundationNative.DictionarySetValue(dict, MacOsSecurityRuntime.KSecReturnData, MacOsSecurityRuntime.KCfBooleanTrue)
                MacOsCoreFoundationNative.DictionarySetValue(dict, MacOsSecurityRuntime.KSecMatchLimit, MacOsSecurityRuntime.KSecMatchLimitOne)
            }
            return dict
        } finally {
            ReleaseCf(acctRef)
            ReleaseCf(svcRef)
        }
    }

    private func CreateCfString(value string) nint {
        let bytes = Encoding.UTF8.GetBytes(value)
        let allocSize = if bytes.Length > 0 { bytes.Length } else { 1 }
        let mem = Marshal.AllocHGlobal(allocSize)
        try {
            if bytes.Length > 0 {
                Marshal.Copy(bytes, 0, mem, bytes.Length)
            } else {
                Marshal.WriteByte(mem, 0, uint8(0))
            }
            return MacOsCoreFoundationNative.StringCreateWithBytes(
                IntPtr.Zero,
                mem,
                nint(bytes.Length),
                KeychainNativeConstants.CfStringEncodingUtf8,
                uint8(0)
            )
        } finally {
            Marshal.FreeHGlobal(mem)
        }
    }

    private func CreateCfData(bytes []uint8) nint {
        let allocSize = if bytes.Length > 0 { bytes.Length } else { 1 }
        let mem = Marshal.AllocHGlobal(allocSize)
        try {
            if bytes.Length > 0 {
                Marshal.Copy(bytes, 0, mem, bytes.Length)
            } else {
                Marshal.WriteByte(mem, 0, uint8(0))
            }
            return MacOsCoreFoundationNative.DataCreate(IntPtr.Zero, mem, nint(bytes.Length))
        } finally {
            for i in 0 ... allocSize {
                Marshal.WriteByte(mem, i, uint8(0))
            }
            Marshal.FreeHGlobal(mem)
        }
    }

    private func ReleaseCf(cfRef nint) {
        if cfRef != IntPtr.Zero {
            MacOsCoreFoundationNative.Release(cfRef)
        }
    }

    private func MapOsStatus(status int32, operation string, treatAllAsUnavailable bool) KeychainResult {
        let detail = "macOS Security $operation failed with OSStatus=$status."
        if treatAllAsUnavailable ||
           status == KeychainNativeConstants.ErrSecNoDefaultKeychain ||
           status == KeychainNativeConstants.ErrSecNoSuchKeychain ||
           status == KeychainNativeConstants.ErrSecInteractionNotAllowed ||
           status == KeychainNativeConstants.ErrSecAuthFailed ||
           status == KeychainNativeConstants.ErrSecUserCanceled ||
           status == KeychainNativeConstants.ErrSecNotAvailable {
            return KeychainResult.Unavailable(detail, status)
        }
        return KeychainResult.Failed(KeychainStatus.Error, detail, status)
    }
}

internal shared class MacOsSecurityNative {
    @DllImport("/System/Library/Frameworks/Security.framework/Security", EntryPoint: "SecItemAdd")
    internal func SecItemAdd(attributes nint, result nint) int32;

    @DllImport("/System/Library/Frameworks/Security.framework/Security", EntryPoint: "SecItemCopyMatching")
    internal func SecItemCopyMatching(query nint, out result nint) int32;

    @DllImport("/System/Library/Frameworks/Security.framework/Security", EntryPoint: "SecItemUpdate")
    internal func SecItemUpdate(query nint, attributesToUpdate nint) int32;

    @DllImport("/System/Library/Frameworks/Security.framework/Security", EntryPoint: "SecItemDelete")
    internal func SecItemDelete(query nint) int32;

    @DllImport("/System/Library/Frameworks/Security.framework/Security", EntryPoint: "SecKeychainCopyDefault")
    internal func SecKeychainCopyDefault(out keychain nint) int32;

    @DllImport("/System/Library/Frameworks/Security.framework/Security", EntryPoint: "SecKeychainGetStatus")
    internal func SecKeychainGetStatus(keychain nint, out status uint32) int32;

    @DllImport("/System/Library/Frameworks/Security.framework/Security", EntryPoint: "SecKeychainGetUserInteractionAllowed")
    internal func SecKeychainGetUserInteractionAllowed(out state uint8) int32;

    @DllImport("/System/Library/Frameworks/Security.framework/Security", EntryPoint: "SecKeychainSetUserInteractionAllowed")
    internal func SecKeychainSetUserInteractionAllowed(state uint8) int32;
}

internal shared class MacOsCoreFoundationNative {
    @DllImport("/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation", EntryPoint: "CFDictionaryCreateMutable")
    internal func DictionaryCreateMutable(
        allocator nint,
        capacity nint,
        keyCallBacks nint,
        valueCallBacks nint
    ) nint;

    @DllImport("/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation", EntryPoint: "CFDictionarySetValue")
    internal func DictionarySetValue(theDict nint, key nint, value nint);

    @DllImport("/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation", EntryPoint: "CFStringCreateWithBytes")
    internal func StringCreateWithBytes(
        alloc nint,
        bytes nint,
        numBytes nint,
        encoding uint32,
        isExternalRepresentation uint8
    ) nint;

    @DllImport("/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation", EntryPoint: "CFDataCreate")
    internal func DataCreate(allocator nint, bytes nint, length nint) nint;

    @DllImport("/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation", EntryPoint: "CFDataGetLength")
    internal func DataGetLength(theData nint) nint;

    @DllImport("/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation", EntryPoint: "CFDataGetBytePtr")
    internal func DataGetBytePtr(theData nint) nint;

    @DllImport("/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation", EntryPoint: "CFRelease")
    internal func Release(cf nint);
}
