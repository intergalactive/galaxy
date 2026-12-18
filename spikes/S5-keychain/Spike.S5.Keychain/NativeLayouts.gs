package Galaxy.Spikes.S5.Keychain

import System
import System.Runtime.InteropServices

public shared class KeychainNativeConstants {
    // Linux libsecret constants
    public const LibSecretLibraryName string = "libsecret-1.so.0"
    public const LibGlibLibraryName string = "libglib-2.0.so.0"
    public const LibGobjectLibraryName string = "libgobject-2.0.so.0"
    public const SecretServiceFlagNone int32 = 0
    public const SecretServiceFlagOpenSession int32 = 2
    public const SecretSearchAll int32 = 2
    public const SecretErrorProtocol int32 = 1
    public const SecretErrorIsLocked int32 = 2
    public const SecretErrorAlreadyExists int32 = 4
    public const SecretCollectionDefault string = "default"
    public const SecretSchemaGenericName string = "org.freedesktop.Secret.Generic"
    public const SecretSchemaFlagNone int32 = 0
    public const SecretSchemaFlagDontMatchName int32 = 2
    public const SecretSchemaAttributeTypeString int32 = 0
    public const SecretSchemaAttributeTypeInteger int32 = 1
    public const SecretSchemaAttributeTypeBoolean int32 = 2
    public const SecretAttributeService string = "service"
    public const SecretAttributeUsername string = "username"

    // macOS Security & CoreFoundation constants
    public const MacOsSecurityLibraryPath string = "/System/Library/Frameworks/Security.framework/Security"
    public const MacOsCoreFoundationLibraryPath string = "/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation"
    public const CfStringEncodingUtf8 uint32 = 0x08000100U
    public const ErrSecSuccess int32 = 0
    public const ErrSecUserCanceled int32 = -128
    public const ErrSecNotAvailable int32 = -25291
    public const ErrSecAuthFailed int32 = -25293
    public const ErrSecNoSuchKeychain int32 = -25294
    public const ErrSecDuplicateItem int32 = -25299
    public const ErrSecItemNotFound int32 = -25300
    public const ErrSecNoDefaultKeychain int32 = -25307
    public const ErrSecInteractionNotAllowed int32 = -25308
    public const SecUnlockStateStatus uint32 = 1U

    // Windows Credential Manager constants (wincred.h / winerror.h)
    public const WinAdvapi32LibraryName string = "advapi32.dll"
    public const CredTypeGeneric uint32 = 1U
    public const CredPersistSession uint32 = 1U
    public const CredPersistLocalMachine uint32 = 2U
    public const CredPersistEnterprise uint32 = 3U
    public const CredMaxCredentialBlobSize int32 = 2560
    public const ErrorAccessDenied int32 = 5
    public const ErrorInvalidParameter int32 = 87
    public const ErrorBadArguments int32 = 160
    public const ErrorServiceNotActive int32 = 1062
    public const ErrorNotFound int32 = 1168
    public const ErrorNoSuchLogonSession int32 = 1312
    public const RpcServerUnavailable int32 = 1722
    public const RpcXBadStubData int32 = 1783
}

// Windows FILETIME (8 bytes, 4-byte alignment on both 32-bit and 64-bit).
@StructLayout(LayoutKind.Sequential)
public struct Win32FileTime {
    public var LowDateTime uint32
    public var HighDateTime uint32
}

// Windows CREDENTIALW (wincred.h): 80 bytes on 64-bit (x64 & arm64), 52 bytes on 32-bit.
@StructLayout(LayoutKind.Sequential)
public struct Win32CredentialW {
    public var Flags uint32
    public var Type uint32
    public var TargetName nint
    public var Comment nint
    public var LastWritten Win32FileTime
    public var CredentialBlobSize uint32
    public var CredentialBlob nint
    public var Persist uint32
    public var AttributeCount uint32
    public var Attributes nint
    public var TargetAlias nint
    public var UserName nint
}

// GLib GError (glib/gerror.h): 16 bytes on 64-bit, 12 bytes on 32-bit.
@StructLayout(LayoutKind.Sequential)
public struct GLibError {
    public var Domain uint32
    public var Code int32
    public var Message nint
}

// libsecret SecretSchemaAttribute (libsecret/secret-schema.h): 16 bytes on 64-bit, 8 bytes on 32-bit.
@StructLayout(LayoutKind.Sequential)
public struct SecretSchemaAttribute {
    public var Name nint
    public var Type int32
}

// Fixed 32-element attribute array matching `SecretSchemaAttribute attributes[32]` in C ABI.
@StructLayout(LayoutKind.Sequential)
public struct SecretSchemaAttributeArray32 {
    public var Attr00 SecretSchemaAttribute
    public var Attr01 SecretSchemaAttribute
    public var Attr02 SecretSchemaAttribute
    public var Attr03 SecretSchemaAttribute
    public var Attr04 SecretSchemaAttribute
    public var Attr05 SecretSchemaAttribute
    public var Attr06 SecretSchemaAttribute
    public var Attr07 SecretSchemaAttribute
    public var Attr08 SecretSchemaAttribute
    public var Attr09 SecretSchemaAttribute
    public var Attr10 SecretSchemaAttribute
    public var Attr11 SecretSchemaAttribute
    public var Attr12 SecretSchemaAttribute
    public var Attr13 SecretSchemaAttribute
    public var Attr14 SecretSchemaAttribute
    public var Attr15 SecretSchemaAttribute
    public var Attr16 SecretSchemaAttribute
    public var Attr17 SecretSchemaAttribute
    public var Attr18 SecretSchemaAttribute
    public var Attr19 SecretSchemaAttribute
    public var Attr20 SecretSchemaAttribute
    public var Attr21 SecretSchemaAttribute
    public var Attr22 SecretSchemaAttribute
    public var Attr23 SecretSchemaAttribute
    public var Attr24 SecretSchemaAttribute
    public var Attr25 SecretSchemaAttribute
    public var Attr26 SecretSchemaAttribute
    public var Attr27 SecretSchemaAttribute
    public var Attr28 SecretSchemaAttribute
    public var Attr29 SecretSchemaAttribute
    public var Attr30 SecretSchemaAttribute
    public var Attr31 SecretSchemaAttribute
}

// libsecret SecretSchema (libsecret/secret-schema.h): 592 bytes on 64-bit, 296 bytes on 32-bit.
@StructLayout(LayoutKind.Sequential)
public struct SecretSchema {
    public var Name nint
    public var Flags int32
    public var Attributes SecretSchemaAttributeArray32
    public var Reserved int32
    public var Reserved1 nint
    public var Reserved2 nint
    public var Reserved3 nint
    public var Reserved4 nint
    public var Reserved5 nint
    public var Reserved6 nint
    public var Reserved7 nint
}
