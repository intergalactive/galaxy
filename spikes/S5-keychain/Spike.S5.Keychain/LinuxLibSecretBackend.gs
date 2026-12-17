package Galaxy.Spikes.S5.Keychain

import System
import System.Runtime.CompilerServices
import System.Runtime.InteropServices
import System.Threading

public class LinuxLibSecretBackend : IKeychainBackend {
    private const ProbeService string = "intergalactive.galaxy.s5.probe"
    private const ProbeAccount string = "availability-check"

    private let initGate object = Object()
    private var initialized bool = false
    private var loaded bool = false
    private var loadError string = ""

    private var gStrHashPtr nint = IntPtr.Zero
    private var gStrEqualPtr nint = IntPtr.Zero
    private var gFreePtr nint = IntPtr.Zero
    private var schemaPtr nint = IntPtr.Zero
    private var defaultCollectionPtr nint = IntPtr.Zero

    public prop Name string -> "linux-libsecret"

    public func Probe() KeychainResult {
        if let unavailable = EnsureReady() {
            return unavailable
        }
        let attrs = BuildAttributesHashTable(ProbeService, ProbeAccount)
        if attrs == IntPtr.Zero {
            return KeychainResult.Unavailable("libsecret unavailable: g_hash_table_new_full returned NULL.")
        }
        try {
            var errorPtr nint = IntPtr.Zero
            let passwordPtr = LinuxLibSecretNative.SecretPasswordLookupvSync(
                schemaPtr,
                attrs,
                IntPtr.Zero,
                out errorPtr
            )
            if passwordPtr != IntPtr.Zero {
                LinuxLibSecretNative.SecretPasswordFree(passwordPtr)
            }
            if errorPtr != IntPtr.Zero {
                return ReadAndFreeGError(errorPtr, "probe", true)
            }
            return KeychainResult.Ok("Linux libsecret default Secret Service is available.")
        } finally {
            LinuxGlibNative.HashTableUnref(attrs)
        }
    }

    public func Put(service string, account string, secret string) KeychainResult {
        if secret.Contains('\0') {
            return KeychainResult.Failed(
                KeychainStatus.Error,
                "Secret contains a NUL character, which cannot be stored via C-string libsecret password API."
            )
        }
        if let unavailable = EnsureReady() {
            return unavailable
        }

        let attrs = BuildAttributesHashTable(service, account)
        if attrs == IntPtr.Zero {
            return KeychainResult.Unavailable("libsecret unavailable: g_hash_table_new_full returned NULL.")
        }

        let label = "$service/$account"
        var labelPtr nint = IntPtr.Zero
        var secretPtr nint = IntPtr.Zero
        try {
            labelPtr = Marshal.StringToCoTaskMemUTF8(label)
            secretPtr = Marshal.StringToCoTaskMemUTF8(secret)

            var errorPtr nint = IntPtr.Zero
            let stored = LinuxLibSecretNative.SecretPasswordStorevSync(
                schemaPtr,
                attrs,
                defaultCollectionPtr,
                labelPtr,
                secretPtr,
                IntPtr.Zero,
                out errorPtr
            )
            if errorPtr != IntPtr.Zero {
                return ReadAndFreeGError(errorPtr, "put", false)
            }
            if stored == 0 {
                return KeychainResult.Failed(
                    KeychainStatus.Error,
                    "secret_password_storev_sync returned FALSE without a GError."
                )
            }
            return KeychainResult.Ok("Stored secret in Linux libsecret default collection with label '$label'.")
        } finally {
            if secretPtr != IntPtr.Zero {
                Marshal.ZeroFreeCoTaskMemUTF8(secretPtr)
            }
            if labelPtr != IntPtr.Zero {
                Marshal.FreeCoTaskMem(labelPtr)
            }
            LinuxGlibNative.HashTableUnref(attrs)
        }
    }

    public func Get(service string, account string) KeychainResult {
        if let unavailable = EnsureReady() {
            return unavailable
        }

        let attrs = BuildAttributesHashTable(service, account)
        if attrs == IntPtr.Zero {
            return KeychainResult.Unavailable("libsecret unavailable: g_hash_table_new_full returned NULL.")
        }
        try {
            var errorPtr nint = IntPtr.Zero
            let passwordPtr = LinuxLibSecretNative.SecretPasswordLookupvSync(
                schemaPtr,
                attrs,
                IntPtr.Zero,
                out errorPtr
            )
            if errorPtr != IntPtr.Zero {
                if passwordPtr != IntPtr.Zero {
                    LinuxLibSecretNative.SecretPasswordFree(passwordPtr)
                }
                return ReadAndFreeGError(errorPtr, "get", false)
            }
            if passwordPtr == IntPtr.Zero {
                return KeychainResult.NotFound("No secret found in Linux libsecret for service='$service', account='$account'.")
            }
            try {
                let value = Marshal.PtrToStringUTF8(passwordPtr) ?? ""
                return KeychainResult.Found(value)
            } finally {
                LinuxLibSecretNative.SecretPasswordFree(passwordPtr)
            }
        } finally {
            LinuxGlibNative.HashTableUnref(attrs)
        }
    }

    public func Delete(service string, account string) KeychainResult {
        if let unavailable = EnsureReady() {
            return unavailable
        }

        let attrs = BuildAttributesHashTable(service, account)
        if attrs == IntPtr.Zero {
            return KeychainResult.Unavailable("libsecret unavailable: g_hash_table_new_full returned NULL.")
        }
        try {
            var errorPtr nint = IntPtr.Zero
            let cleared = LinuxLibSecretNative.SecretPasswordClearvSync(
                schemaPtr,
                attrs,
                IntPtr.Zero,
                out errorPtr
            )
            if errorPtr != IntPtr.Zero {
                return ReadAndFreeGError(errorPtr, "delete", false)
            }
            if cleared == 0 {
                return KeychainResult.NotFound("No secret matched for deletion in Linux libsecret for service='$service', account='$account'.")
            }
            return KeychainResult.Ok("Deleted secret from Linux libsecret.")
        } finally {
            LinuxGlibNative.HashTableUnref(attrs)
        }
    }

    private func EnsureReady() KeychainResult? {
        if !OperatingSystem.IsLinux() {
            return KeychainResult.Unavailable("Linux libsecret backend is only supported on Linux.")
        }

        let dbusAddress = Environment.GetEnvironmentVariable("DBUS_SESSION_BUS_ADDRESS")
        if dbusAddress == nil || string.IsNullOrWhiteSpace(dbusAddress) {
            return KeychainResult.Unavailable(
                "Linux Secret Service unavailable: DBUS_SESSION_BUS_ADDRESS is not set."
            )
        }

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
        if !NativeLibrary.TryLoad(KeychainNativeConstants.LibSecretLibraryName, out let secretHandle) {
            loadError = "Linux libsecret unavailable: failed to dynamically load '${KeychainNativeConstants.LibSecretLibraryName}'."
            return false
        }
        if !NativeLibrary.TryLoad(KeychainNativeConstants.LibGlibLibraryName, out let glibHandle) {
            loadError = "Linux libsecret unavailable: failed to dynamically load '${KeychainNativeConstants.LibGlibLibraryName}'."
            return false
        }

        if !NativeLibrary.TryGetExport(glibHandle, "g_str_hash", out let strHash) ||
           !NativeLibrary.TryGetExport(glibHandle, "g_str_equal", out let strEqual) ||
           !NativeLibrary.TryGetExport(glibHandle, "g_free", out let gFree) {
            loadError = "Linux libsecret unavailable: required GLib hash-table symbols (g_str_hash/g_str_equal/g_free) are missing."
            return false
        }

        NativeLibraryResolver.RegisterHandle(KeychainNativeConstants.LibSecretLibraryName, secretHandle)
        NativeLibraryResolver.RegisterHandle(KeychainNativeConstants.LibGlibLibraryName, glibHandle)

        gStrHashPtr = strHash
        gStrEqualPtr = strEqual
        gFreePtr = gFree

        // Allocate static-storage-duration SecretSchema matching C's `static const SecretSchema`.
        // Name = "org.freedesktop.Secret.Generic", Flags = SECRET_SCHEMA_DONT_MATCH_NAME (2),
        // Attributes = { {"service", STRING}, {"username", STRING}, {NULL, 0} }.
        let schemaSize = Unsafe.SizeOf[SecretSchema]()
        let schemaMem = Marshal.AllocHGlobal(schemaSize)
        for offset in 0 ... schemaSize {
            Marshal.WriteByte(schemaMem, offset, uint8(0))
        }

        let schemaNamePtr = Marshal.StringToCoTaskMemUTF8(KeychainNativeConstants.SecretSchemaGenericName)
        let attrServiceNamePtr = Marshal.StringToCoTaskMemUTF8(KeychainNativeConstants.SecretAttributeService)
        let attrUsernameNamePtr = Marshal.StringToCoTaskMemUTF8(KeychainNativeConstants.SecretAttributeUsername)
        defaultCollectionPtr = Marshal.StringToCoTaskMemUTF8(KeychainNativeConstants.SecretCollectionDefault)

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

        schemaPtr = schemaMem
        return true
    }

    private func BuildAttributesHashTable(service string, account string) nint {
        let ht = LinuxGlibNative.HashTableNewFull(gStrHashPtr, gStrEqualPtr, gFreePtr, gFreePtr)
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
        try {
            domain = uint32(Marshal.ReadInt32(errorPtr, 0))
            code = Marshal.ReadInt32(errorPtr, 4)
            let msgPtr = Marshal.ReadIntPtr(errorPtr, 8)
            if msgPtr != IntPtr.Zero {
                message = Marshal.PtrToStringUTF8(msgPtr) ?? ""
            }
        } finally {
            LinuxGlibNative.ErrorFree(errorPtr)
        }

        let detail = "Linux libsecret $operation failed (GError domain=$domain, code=$code): $message"
        if treatAllAsUnavailable || IsLikelyUnavailableGError(message) {
            return KeychainResult.Unavailable(detail, code)
        }
        return KeychainResult.Failed(KeychainStatus.Error, detail, code)
    }

    private func IsLikelyUnavailableGError(message string) bool {
        return message.Contains("org.freedesktop.secrets", StringComparison.OrdinalIgnoreCase) ||
               message.Contains("dbus", StringComparison.OrdinalIgnoreCase) ||
               message.Contains("Cannot autolaunch", StringComparison.OrdinalIgnoreCase) ||
               message.Contains("Failed to execute child process", StringComparison.OrdinalIgnoreCase) ||
               message.Contains("locked", StringComparison.OrdinalIgnoreCase) ||
               message.Contains("dismissed", StringComparison.OrdinalIgnoreCase) ||
               message.Contains("ServiceUnknown", StringComparison.OrdinalIgnoreCase) ||
               message.Contains("NoReply", StringComparison.OrdinalIgnoreCase) ||
               message.Contains("connection", StringComparison.OrdinalIgnoreCase)
    }
}

internal shared class LinuxLibSecretNative {
    @DllImport("libsecret-1.so.0", EntryPoint: "secret_password_storev_sync")
    internal func SecretPasswordStorevSync(
        schema nint,
        attributes nint,
        collection nint,
        label nint,
        password nint,
        cancellable nint,
        out error nint
    ) int32;

    @DllImport("libsecret-1.so.0", EntryPoint: "secret_password_lookupv_sync")
    internal func SecretPasswordLookupvSync(
        schema nint,
        attributes nint,
        cancellable nint,
        out error nint
    ) nint;

    @DllImport("libsecret-1.so.0", EntryPoint: "secret_password_clearv_sync")
    internal func SecretPasswordClearvSync(
        schema nint,
        attributes nint,
        cancellable nint,
        out error nint
    ) int32;

    @DllImport("libsecret-1.so.0", EntryPoint: "secret_password_free")
    internal func SecretPasswordFree(password nint);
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

    @DllImport("libglib-2.0.so.0", EntryPoint: "g_strdup")
    internal func Strdup(str nint) nint;

    @DllImport("libglib-2.0.so.0", EntryPoint: "g_error_free")
    internal func ErrorFree(error nint);
}
