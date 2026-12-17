package Galaxy.Spikes.S5.Keychain

import System
import System.IO
import System.Runtime.CompilerServices
import System.Runtime.InteropServices
import System.Text
import System.Threading

internal shared class LinuxLibSecretRuntime {
    private let initGate object = Object()
    private var initialized bool = false
    private var loaded bool = false
    private var loadError string = ""

    internal var GStrHashPtr nint = IntPtr.Zero
    internal var GStrEqualPtr nint = IntPtr.Zero
    internal var GFreePtr nint = IntPtr.Zero
    internal var GObjectUnrefPtr nint = IntPtr.Zero
    internal var SchemaPtr nint = IntPtr.Zero
    internal var DefaultCollectionPtr nint = IntPtr.Zero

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
        var secretHandle nint = IntPtr.Zero
        var glibHandle nint = IntPtr.Zero
        var gobjHandle nint = IntPtr.Zero
        var schemaMem nint = IntPtr.Zero
        var schemaNamePtr nint = IntPtr.Zero
        var attrServiceNamePtr nint = IntPtr.Zero
        var attrUsernameNamePtr nint = IntPtr.Zero
        var defaultCollPtr nint = IntPtr.Zero
        var succeeded = false

        try {
            if !NativeLibrary.TryLoad(KeychainNativeConstants.LibSecretLibraryName, out secretHandle) {
                loadError = "Linux libsecret unavailable: failed to dynamically load '${KeychainNativeConstants.LibSecretLibraryName}'."
                return false
            }
            if !NativeLibrary.TryLoad(KeychainNativeConstants.LibGlibLibraryName, out glibHandle) {
                loadError = "Linux libsecret unavailable: failed to dynamically load '${KeychainNativeConstants.LibGlibLibraryName}'."
                return false
            }
            if !NativeLibrary.TryLoad(KeychainNativeConstants.LibGobjectLibraryName, out gobjHandle) {
                loadError = "Linux libsecret unavailable: failed to dynamically load '${KeychainNativeConstants.LibGobjectLibraryName}'."
                return false
            }

            if !NativeLibrary.TryGetExport(glibHandle, "g_str_hash", out let strHash) ||
               !NativeLibrary.TryGetExport(glibHandle, "g_str_equal", out let strEqual) ||
               !NativeLibrary.TryGetExport(glibHandle, "g_free", out let gFree) ||
               !NativeLibrary.TryGetExport(glibHandle, "g_quark_to_string", out _) ||
               !NativeLibrary.TryGetExport(glibHandle, "g_list_free_full", out _) ||
               !NativeLibrary.TryGetExport(gobjHandle, "g_object_unref", out let objectUnref) ||
               !NativeLibrary.TryGetExport(secretHandle, "secret_service_store_sync", out _) ||
               !NativeLibrary.TryGetExport(secretHandle, "secret_service_lookup_sync", out _) ||
               !NativeLibrary.TryGetExport(secretHandle, "secret_service_clear_sync", out _) ||
               !NativeLibrary.TryGetExport(secretHandle, "secret_value_new", out _) ||
               !NativeLibrary.TryGetExport(secretHandle, "secret_value_get", out _) ||
               !NativeLibrary.TryGetExport(secretHandle, "secret_value_get_text", out _) ||
               !NativeLibrary.TryGetExport(secretHandle, "secret_value_unref", out _) ||
               !NativeLibrary.TryGetExport(secretHandle, "secret_service_search_sync", out _) ||
               !NativeLibrary.TryGetExport(secretHandle, "secret_item_get_locked", out _) ||
               !NativeLibrary.TryGetExport(secretHandle, "secret_service_get_sync", out _) {
                loadError = "Linux libsecret unavailable: required libsecret/GLib/GObject symbols are missing."
                return false
            }

            // Allocate process-wide static-storage-duration SecretSchema matching C's `static const SecretSchema`.
            // Name = "org.freedesktop.Secret.Generic", Flags = SECRET_SCHEMA_DONT_MATCH_NAME (2),
            // Attributes = { {"service", STRING}, {"username", STRING}, {NULL, 0} }.
            let schemaSize = Unsafe.SizeOf[SecretSchema]()
            schemaMem = Marshal.AllocHGlobal(schemaSize)
            for offset in 0 ... schemaSize {
                Marshal.WriteByte(schemaMem, offset, uint8(0))
            }

            schemaNamePtr = Marshal.StringToCoTaskMemUTF8(KeychainNativeConstants.SecretSchemaGenericName)
            attrServiceNamePtr = Marshal.StringToCoTaskMemUTF8(KeychainNativeConstants.SecretAttributeService)
            attrUsernameNamePtr = Marshal.StringToCoTaskMemUTF8(KeychainNativeConstants.SecretAttributeUsername)
            defaultCollPtr = Marshal.StringToCoTaskMemUTF8(KeychainNativeConstants.SecretCollectionDefault)

            let ptrSize = IntPtr.Size
            let attrStride = ptrSize * 2
            let attrsOffset = ptrSize * 2

            Marshal.WriteIntPtr(schemaMem, 0, schemaNamePtr)
            Marshal.WriteInt32(schemaMem, ptrSize, KeychainNativeConstants.SecretSchemaFlagDontMatchName)

            // attributes[0] = { "service", SECRET_SCHEMA_ATTRIBUTE_STRING (0) }
            Marshal.WriteIntPtr(schemaMem, attrsOffset, attrServiceNamePtr)
            Marshal.WriteInt32(schemaMem, attrsOffset + ptrSize, KeychainNativeConstants.SecretSchemaAttributeTypeString)

            // attributes[1] = { "username", SECRET_SCHEMA_ATTRIBUTE_STRING (0) }
            Marshal.WriteIntPtr(schemaMem, attrsOffset + attrStride, attrUsernameNamePtr)
            Marshal.WriteInt32(schemaMem, attrsOffset + attrStride + ptrSize, KeychainNativeConstants.SecretSchemaAttributeTypeString)

            NativeLibraryResolver.RegisterHandle(KeychainNativeConstants.LibSecretLibraryName, secretHandle)
            NativeLibraryResolver.RegisterHandle(KeychainNativeConstants.LibGlibLibraryName, glibHandle)
            NativeLibraryResolver.RegisterHandle(KeychainNativeConstants.LibGobjectLibraryName, gobjHandle)

            GStrHashPtr = strHash
            GStrEqualPtr = strEqual
            GFreePtr = gFree
            GObjectUnrefPtr = objectUnref
            SchemaPtr = schemaMem
            DefaultCollectionPtr = defaultCollPtr
            succeeded = true
            return true
        } finally {
            if !succeeded {
                if defaultCollPtr != IntPtr.Zero {
                    Marshal.FreeCoTaskMem(defaultCollPtr)
                }
                if attrUsernameNamePtr != IntPtr.Zero {
                    Marshal.FreeCoTaskMem(attrUsernameNamePtr)
                }
                if attrServiceNamePtr != IntPtr.Zero {
                    Marshal.FreeCoTaskMem(attrServiceNamePtr)
                }
                if schemaNamePtr != IntPtr.Zero {
                    Marshal.FreeCoTaskMem(schemaNamePtr)
                }
                if schemaMem != IntPtr.Zero {
                    Marshal.FreeHGlobal(schemaMem)
                }
                if gobjHandle != IntPtr.Zero {
                    NativeLibrary.Free(gobjHandle)
                }
                if glibHandle != IntPtr.Zero {
                    NativeLibrary.Free(glibHandle)
                }
                if secretHandle != IntPtr.Zero {
                    NativeLibrary.Free(secretHandle)
                }
            }
        }
    }
}

public class LinuxLibSecretBackend : IKeychainBackend {
    private const ProbeService string = "intergalactive.galaxy.s5.probe"
    private const ProbeAccount string = "availability-check"

    public prop Name string -> "linux-libsecret"

    public func Probe() KeychainResult -> Lookup(ProbeService, ProbeAccount, true)

    public func Put(service string, account string, secret string) KeychainResult {
        if secret.Contains('\0') {
            return KeychainResult.Failed(
                KeychainStatus.Error,
                "Secret contains a NUL character, which cannot be stored as a libsecret text value."
            )
        }
        return WithSecretService("put", service, account, (servicePtr nint, attrs nint) ->
            Store(servicePtr, attrs, "$service/$account", secret))
    }

    private func CreateTextValue(secret string) nint {
        let contentType = Marshal.StringToCoTaskMemUTF8("text/plain")
        var secretPtr nint = IntPtr.Zero
        try {
            secretPtr = Marshal.StringToCoTaskMemUTF8(secret)
            // secret_value_new copies the NUL-terminated input into its own secure buffer.
            return LinuxLibSecretNative.SecretValueNew(secretPtr, nint(-1), contentType)
        } finally {
            if secretPtr != IntPtr.Zero {
                Marshal.ZeroFreeCoTaskMemUTF8(secretPtr)
            }
            Marshal.FreeCoTaskMem(contentType)
        }
    }

    private func Store(servicePtr nint, attrs nint, label string, secret string) KeychainResult {
        let value = CreateTextValue(secret)
        if value == IntPtr.Zero {
            return KeychainResult.Failed(KeychainStatus.Error, "secret_value_new returned NULL.")
        }
        var labelPtr nint = IntPtr.Zero
        try {
            labelPtr = Marshal.StringToCoTaskMemUTF8(label)
            var errorPtr nint = IntPtr.Zero
            let stored = LinuxLibSecretNative.SecretServiceStoreSync(
                servicePtr,
                LinuxLibSecretRuntime.SchemaPtr,
                attrs,
                LinuxLibSecretRuntime.DefaultCollectionPtr,
                labelPtr,
                value,
                IntPtr.Zero,
                out errorPtr
            )
            if errorPtr != IntPtr.Zero {
                return ReadAndFreeGError(errorPtr, "put", false)
            }
            if stored == 0 {
                return KeychainResult.Failed(
                    KeychainStatus.Error,
                    "secret_service_store_sync returned FALSE without a GError."
                )
            }
            return KeychainResult.Ok("Stored secret in Linux libsecret default collection with label '$label'.")
        } finally {
            LinuxLibSecretNative.SecretValueUnref(value)
            if labelPtr != IntPtr.Zero {
                Marshal.FreeCoTaskMem(labelPtr)
            }
        }
    }

    public func Get(service string, account string) KeychainResult -> Lookup(service, account, false)

    private func Lookup(service string, account string, probe bool) KeychainResult {
        let operation = if probe { "probe" } else { "get" }
        return WithSecretService(operation, service, account, (servicePtr nint, attrs nint) -> {
            var errorPtr nint = IntPtr.Zero
            let value = LinuxLibSecretNative.SecretServiceLookupSync(
                servicePtr,
                LinuxLibSecretRuntime.SchemaPtr,
                attrs,
                IntPtr.Zero,
                out errorPtr
            )
            try {
                if errorPtr != IntPtr.Zero {
                    return ReadAndFreeGError(errorPtr, operation, probe)
                }
                if probe {
                    return KeychainResult.Ok("Linux libsecret default Secret Service is available.")
                }
                if value == IntPtr.Zero {
                    if !TryInspectMatchingItems(servicePtr, attrs, "get", out let hasAny, out let hasLocked, out let searchErr) {
                        return searchErr ?? KeychainResult.Failed(KeychainStatus.Error, "Linux libsecret get search failed.")
                    }
                    return ClassifyEmptyLookupResult(hasAny, hasLocked, service, account)
                }
                if LinuxLibSecretNative.SecretValueGetText(value) == IntPtr.Zero {
                    return KeychainResult.Failed(KeychainStatus.Error, "Linux libsecret returned a non-text secret.")
                }
                let rawPtr = LinuxLibSecretNative.SecretValueGet(value, out let byteLength)
                if byteLength == nuint(0) {
                    return KeychainResult.Found("")
                }
                if rawPtr == IntPtr.Zero || byteLength > nuint(int32.MaxValue) {
                    return KeychainResult.Failed(KeychainStatus.Error, "Linux libsecret returned an unreadable secret buffer (length=$byteLength).")
                }
                let length = int32(byteLength)
                let buffer = [length]uint8
                var copied = false
                try {
                    Marshal.Copy(rawPtr, buffer, 0, length)
                    copied = true
                } finally {
                    if !copied {
                        Array.Clear(buffer, 0, buffer.Length)
                    }
                }
                return DecodeUtf8SecretAndClear(buffer)
            } finally {
                if value != IntPtr.Zero {
                    LinuxLibSecretNative.SecretValueUnref(value)
                }
            }
        })
    }

    public func Delete(service string, account string) KeychainResult {
        return WithSecretService("delete", service, account, (servicePtr nint, attrs nint) -> {
            var errorPtr nint = IntPtr.Zero
            let cleared = LinuxLibSecretNative.SecretServiceClearSync(
                servicePtr,
                LinuxLibSecretRuntime.SchemaPtr,
                attrs,
                IntPtr.Zero,
                out errorPtr
            )
            if errorPtr != IntPtr.Zero {
                return ReadAndFreeGError(errorPtr, "delete", false)
            }
            if !TryInspectMatchingItems(servicePtr, attrs, "delete", out let hasAny, out let hasLocked, out let searchErr) {
                return searchErr ?? KeychainResult.Failed(KeychainStatus.Error, "Linux libsecret delete search failed.")
            }
            return ClassifyPostClearResult(cleared != 0, hasAny, hasLocked, service, account)
        })
    }

    private func TryInspectMatchingItems(
        servicePtr nint,
        attrs nint,
        operation string,
        out hasAnyMatch bool,
        out hasLockedMatch bool,
        out errorResult KeychainResult?
    ) bool {
        hasAnyMatch = false
        hasLockedMatch = false
        errorResult = nil

        // Metadata-only search on the same service (no UNLOCK, no LOAD_SECRETS).
        var errorPtr nint = IntPtr.Zero
        let items = LinuxLibSecretNative.SecretServiceSearchSync(
            servicePtr,
            LinuxLibSecretRuntime.SchemaPtr,
            attrs,
            KeychainNativeConstants.SecretSearchAll,
            IntPtr.Zero,
            out errorPtr
        )
        try {
            if errorPtr != IntPtr.Zero {
                errorResult = ReadAndFreeGError(errorPtr, "$operation search", false)
                return false
            }
            // GList is three pointers: data (SecretItem*), next, prev.
            var node = items
            while node != IntPtr.Zero {
                hasAnyMatch = true
                let item = Marshal.ReadIntPtr(node, 0)
                if item != IntPtr.Zero && LinuxLibSecretNative.SecretItemGetLocked(item) != 0 {
                    hasLockedMatch = true
                }
                node = Marshal.ReadIntPtr(node, IntPtr.Size)
            }
            return true
        } finally {
            if items != IntPtr.Zero {
                LinuxGlibNative.ListFreeFull(items, LinuxLibSecretRuntime.GObjectUnrefPtr)
            }
        }
    }

    private func WithSecretService(
        operation string,
        service string,
        account string,
        action Func[nint, nint, KeychainResult]
    ) KeychainResult {
        if !OperatingSystem.IsLinux() {
            return KeychainResult.Unavailable("Linux libsecret backend is only supported on Linux.")
        }

        let dbusAddress = Environment.GetEnvironmentVariable("DBUS_SESSION_BUS_ADDRESS")
        if dbusAddress == nil || string.IsNullOrWhiteSpace(dbusAddress) {
            return KeychainResult.Unavailable(
                "Linux Secret Service unavailable: DBUS_SESSION_BUS_ADDRESS is not set."
            )
        }

        // Refuse libsecret's file-backed backend overrides/fallbacks so os-keychain mode never writes files to disk.
        let secretBackend = Environment.GetEnvironmentVariable("SECRET_BACKEND")
        if secretBackend != nil && !string.IsNullOrWhiteSpace(secretBackend) &&
           !string.Equals(secretBackend.Trim(), "service", StringComparison.OrdinalIgnoreCase) {
            return KeychainResult.Unavailable(
                "Linux Secret Service unavailable: SECRET_BACKEND='${secretBackend.Trim()}' is disallowed in os-keychain mode (no file-backed fallback)."
            )
        }
        let fileTestPath = Environment.GetEnvironmentVariable("SECRET_FILE_TEST_PATH")
        let fileTestPassword = Environment.GetEnvironmentVariable("SECRET_FILE_TEST_PASSWORD")
        if (fileTestPath != nil && !string.IsNullOrWhiteSpace(fileTestPath)) ||
           (fileTestPassword != nil && !string.IsNullOrWhiteSpace(fileTestPassword)) {
            return KeychainResult.Unavailable(
                "Linux Secret Service unavailable: libsecret file-backend test override (SECRET_FILE_TEST_PATH/SECRET_FILE_TEST_PASSWORD) is disallowed in os-keychain mode."
            )
        }
        // Portal selection can take precedence over SECRET_BACKEND=service.
        if File.Exists("/.flatpak-info") || Environment.GetEnvironmentVariable("FLATPAK_ID") != nil ||
           Environment.GetEnvironmentVariable("SNAP") != nil || Environment.GetEnvironmentVariable("SNAP_NAME") != nil ||
           Environment.GetEnvironmentVariable("SNAP_INSTANCE_NAME") != nil {
            return KeychainResult.Unavailable(
                "Linux Secret Service unavailable: Flatpak and Snap portal backends are disallowed in os-keychain mode."
            )
        }

        if let loadUnavailable = LinuxLibSecretRuntime.EnsureLoaded() {
            return loadUnavailable
        }

        // Keep the D-Bus service alive for the entire operation; never invoke backend-selecting password helpers.
        var errorPtr nint = IntPtr.Zero
        let servicePtr = LinuxLibSecretNative.SecretServiceGetSync(
            KeychainNativeConstants.SecretServiceFlagOpenSession,
            IntPtr.Zero,
            out errorPtr
        )
        try {
            if errorPtr != IntPtr.Zero {
                return ReadAndFreeGError(errorPtr, operation, true)
            }
            if servicePtr == IntPtr.Zero {
                return KeychainResult.Unavailable(
                    "Linux Secret Service unavailable: secret_service_get_sync returned NULL for $operation."
                )
            }
            let attrs = BuildAttributesHashTable(service, account)
            if attrs == IntPtr.Zero {
                return KeychainResult.Unavailable("libsecret unavailable: g_hash_table_new_full returned NULL.")
            }
            try {
                return action(servicePtr, attrs)
            } finally {
                LinuxGlibNative.HashTableUnref(attrs)
            }
        } finally {
            if servicePtr != IntPtr.Zero {
                LinuxGobjectNative.ObjectUnref(servicePtr)
            }
        }
    }

    private func BuildAttributesHashTable(service string, account string) nint {
        let ht = LinuxGlibNative.HashTableNewFull(
            LinuxLibSecretRuntime.GStrHashPtr,
            LinuxLibSecretRuntime.GStrEqualPtr,
            LinuxLibSecretRuntime.GFreePtr,
            LinuxLibSecretRuntime.GFreePtr
        )
        if ht == IntPtr.Zero {
            return IntPtr.Zero
        }
        InsertUtf8Attribute(ht, KeychainNativeConstants.SecretAttributeService, service)
        InsertUtf8Attribute(ht, KeychainNativeConstants.SecretAttributeUsername, account)
        return ht
    }

    private func InsertUtf8Attribute(hashTable nint, key string, value string) {
        var keyTemp nint = IntPtr.Zero
        var valTemp nint = IntPtr.Zero
        try {
            keyTemp = Marshal.StringToCoTaskMemUTF8(key)
            valTemp = Marshal.StringToCoTaskMemUTF8(value)
            let dupKey = LinuxGlibNative.Strdup(keyTemp)
            let dupVal = LinuxGlibNative.Strdup(valTemp)
            let _ = LinuxGlibNative.HashTableInsert(hashTable, dupKey, dupVal)
        } finally {
            if valTemp != IntPtr.Zero {
                Marshal.FreeCoTaskMem(valTemp)
            }
            if keyTemp != IntPtr.Zero {
                Marshal.FreeCoTaskMem(keyTemp)
            }
        }
    }

    private func ReadAndFreeGError(errorPtr nint, operation string, treatAllAsUnavailable bool) KeychainResult {
        var domain uint32 = 0U
        var code int32 = 0
        var message = ""
        var domainName = ""
        try {
            domain = uint32(Marshal.ReadInt32(errorPtr, 0))
            code = Marshal.ReadInt32(errorPtr, 4)
            let msgPtr = Marshal.ReadIntPtr(errorPtr, 8)
            if msgPtr != IntPtr.Zero {
                message = Marshal.PtrToStringUTF8(msgPtr) ?? ""
            }
            let quarkPtr = LinuxGlibNative.QuarkToString(domain)
            if quarkPtr != IntPtr.Zero {
                domainName = Marshal.PtrToStringUTF8(quarkPtr) ?? ""
            }
        } finally {
            LinuxGlibNative.ErrorFree(errorPtr)
        }

        let detail = "Linux libsecret $operation failed (GError domain='$domainName'/$domain, code=$code): $message"
        if ClassifyGError(domainName, code, message, treatAllAsUnavailable) == KeychainStatus.Unavailable {
            return KeychainResult.Unavailable(detail, code)
        }
        return KeychainResult.Failed(KeychainStatus.Error, detail, code)
    }

    shared {
        public func DecodeUtf8SecretAndClear(buffer []uint8) KeychainResult {
            try {
                return KeychainResult.Found(UTF8Encoding(false, true).GetString(buffer))
            } catch (DecoderFallbackException) {
                return KeychainResult.Failed(KeychainStatus.Error, "Linux libsecret secret is not valid UTF-8.")
            } finally {
                Array.Clear(buffer, 0, buffer.Length)
            }
        }

        public func ClassifyEmptyLookupResult(
            hasAnyMatch bool,
            hasLockedMatch bool,
            service string,
            account string
        ) KeychainResult {
            if hasLockedMatch {
                return KeychainResult.Unavailable("Linux libsecret cannot read a locked item.")
            }
            if hasAnyMatch {
                return KeychainResult.Failed(
                    KeychainStatus.Error,
                    "Linux libsecret found a matching item without a readable secret."
                )
            }
            return KeychainResult.NotFound("No secret found in Linux libsecret for service='$service', account='$account'.")
        }

        public func ClassifyPostClearResult(
            clearedUnlocked bool,
            hasAnyRemainingMatch bool,
            hasLockedRemainingMatch bool,
            service string,
            account string
        ) KeychainResult {
            if hasLockedRemainingMatch {
                let message = if clearedUnlocked {
                    "Linux libsecret deleted unlocked matches, but a locked matching item remains."
                } else {
                    "Linux libsecret cannot delete a locked item."
                }
                return KeychainResult.Unavailable(message)
            }
            if hasAnyRemainingMatch {
                return KeychainResult.Failed(
                    KeychainStatus.Error,
                    "Linux libsecret still has a matching item after delete."
                )
            }
            if !clearedUnlocked {
                return KeychainResult.NotFound("No secret matched for deletion in Linux libsecret for service='$service', account='$account'.")
            }
            return KeychainResult.Ok("Deleted secret from Linux libsecret.")
        }

        public func ClassifyGError(domainName string, code int32, message string, treatAllAsUnavailable bool) KeychainStatus {
            if domainName == "secret-error" {
                // SECRET_ERROR_ALREADY_EXISTS = 4 is a conflict, even if the message mentions D-Bus.
                if code == KeychainNativeConstants.SecretErrorAlreadyExists {
                    return KeychainStatus.Error
                }
                if code == KeychainNativeConstants.SecretErrorProtocol || code == KeychainNativeConstants.SecretErrorIsLocked {
                    return KeychainStatus.Unavailable
                }
            }
            if treatAllAsUnavailable || domainName == "g-dbus-error-quark" ||
               domainName == "g-io-error-quark" || domainName == "g-spawn-error-quark" ||
               message.Contains("org.freedesktop.secrets", StringComparison.OrdinalIgnoreCase) ||
               message.Contains("dbus", StringComparison.OrdinalIgnoreCase) ||
               message.Contains("could not connect", StringComparison.OrdinalIgnoreCase) ||
               message.Contains("Cannot autolaunch", StringComparison.OrdinalIgnoreCase) ||
               message.Contains("Failed to execute child process", StringComparison.OrdinalIgnoreCase) ||
               message.Contains("locked", StringComparison.OrdinalIgnoreCase) ||
               message.Contains("dismissed", StringComparison.OrdinalIgnoreCase) ||
               message.Contains("ServiceUnknown", StringComparison.OrdinalIgnoreCase) ||
               message.Contains("NoReply", StringComparison.OrdinalIgnoreCase) ||
               message.Contains("connection", StringComparison.OrdinalIgnoreCase) {
                return KeychainStatus.Unavailable
            }
            return KeychainStatus.Error
        }
    }
}

internal shared class LinuxLibSecretNative {
    @DllImport("libsecret-1.so.0", EntryPoint: "secret_service_get_sync")
    internal func SecretServiceGetSync(flags int32, cancellable nint, out error nint) nint;

    @DllImport("libsecret-1.so.0", EntryPoint: "secret_service_search_sync")
    internal func SecretServiceSearchSync(
        service nint,
        schema nint,
        attributes nint,
        flags int32,
        cancellable nint,
        out error nint
    ) nint;

    @DllImport("libsecret-1.so.0", EntryPoint: "secret_item_get_locked")
    internal func SecretItemGetLocked(item nint) int32;

    @DllImport("libsecret-1.so.0", EntryPoint: "secret_service_store_sync")
    internal func SecretServiceStoreSync(
        service nint,
        schema nint,
        attributes nint,
        collection nint,
        label nint,
        value nint,
        cancellable nint,
        out error nint
    ) int32;

    @DllImport("libsecret-1.so.0", EntryPoint: "secret_service_lookup_sync")
    internal func SecretServiceLookupSync(
        service nint,
        schema nint,
        attributes nint,
        cancellable nint,
        out error nint
    ) nint;

    @DllImport("libsecret-1.so.0", EntryPoint: "secret_service_clear_sync")
    internal func SecretServiceClearSync(
        service nint,
        schema nint,
        attributes nint,
        cancellable nint,
        out error nint
    ) int32;

    @DllImport("libsecret-1.so.0", EntryPoint: "secret_value_new")
    internal func SecretValueNew(secret nint, length nint, contentType nint) nint;

    @DllImport("libsecret-1.so.0", EntryPoint: "secret_value_get")
    internal func SecretValueGet(value nint, out length nuint) nint;

    @DllImport("libsecret-1.so.0", EntryPoint: "secret_value_get_text")
    internal func SecretValueGetText(value nint) nint;

    @DllImport("libsecret-1.so.0", EntryPoint: "secret_value_unref")
    internal func SecretValueUnref(value nint);
}

internal shared class LinuxGlibNative {
    @DllImport("libglib-2.0.so.0", EntryPoint: "g_hash_table_new_full")
    internal func HashTableNewFull(
        hashFunc nint,
        keyEqualFunc nint,
        keyDestroyFunc nint,
        valueDestroyFunc nint
    ) nint;

    @DllImport("libglib-2.0.so.0", EntryPoint: "g_hash_table_insert")
    internal func HashTableInsert(hashTable nint, key nint, value nint) int32;

    @DllImport("libglib-2.0.so.0", EntryPoint: "g_hash_table_unref")
    internal func HashTableUnref(hashTable nint);

    @DllImport("libglib-2.0.so.0", EntryPoint: "g_list_free_full")
    internal func ListFreeFull(list nint, freeFunc nint);

    @DllImport("libglib-2.0.so.0", EntryPoint: "g_strdup")
    internal func Strdup(str nint) nint;

    @DllImport("libglib-2.0.so.0", EntryPoint: "g_error_free")
    internal func ErrorFree(error nint);

    @DllImport("libglib-2.0.so.0", EntryPoint: "g_quark_to_string")
    internal func QuarkToString(quark uint32) nint;
}

internal shared class LinuxGobjectNative {
    @DllImport("libgobject-2.0.so.0", EntryPoint: "g_object_unref")
    internal func ObjectUnref(obj nint);
}
