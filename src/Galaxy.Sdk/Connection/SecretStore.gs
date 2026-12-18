package Galaxy.Sdk

public enum SecretStoreKind { Memory, File, OsKeychain, EncryptedFile }

public enum SecretStoreKeyKind { Dpapi, FileDescriptor, File }

public class SecretStore {
    public prop Kind SecretStoreKind { get; }
    public prop Key SecretStoreKey? { get; }

    public init(kind SecretStoreKind, key SecretStoreKey? = nil) {
        Kind = kind
        Key = key
    }
}

public class SecretStoreKey {
    public prop Kind SecretStoreKeyKind { get; }
    public prop FileDescriptor int32? { get; }
    public prop File string? { get; }

    public init(kind SecretStoreKeyKind, fileDescriptor int32? = nil, file string? = nil) {
        Kind = kind
        FileDescriptor = fileDescriptor
        File = file
    }
}
