package Galaxy.Runtime.Core

import System
import System.Collections.Generic
import System.IO
import System.Net.Security
import System.Security.Cryptography
import System.Security.Cryptography.X509Certificates

internal sealed class FetchTrustRoots {
    // SHA-256 of SubjectPublicKeyInfo, not a certificate fingerprint.
    private const EmSignG3 string = "8D417DB2DD8BF5E3084D1E3F196D583849D81BDD4C00C70B9D39369E96B8C782"
    private let replaceSystem bool
    private let roots List[[]uint8] = List[[]uint8]()
    private let denied string
    private let offline bool

    internal init(read Func[string, string?], warn Action[string], denied string = EmSignG3, offline bool = false) {
        this.denied = denied
        this.offline = offline
        let directory = read("SSL_CERT_DIR")
        let file = read("SSL_CERT_FILE")
        replaceSystem = directory != nil || file != nil
        let paths = HashSet[string](if OperatingSystem.IsWindows() { StringComparer.OrdinalIgnoreCase } else { StringComparer.Ordinal })
        let certificates = HashSet[string](StringComparer.Ordinal)
        for key in []string{"NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "CURL_CA_BUNDLE"} {
            let path = if key == "SSL_CERT_FILE" { file } else { read(key) }
            if path != nil { Load(path, key, paths, certificates, warn) }
        }
        if directory != nil {
            for path in directory.Split(Path.PathSeparator) { LoadDirectory(path, paths, certificates, warn) }
        }
    }

    private func LoadDirectory(path string, paths HashSet[string], certificates HashSet[string], warn Action[string]) {
        try {
            let entries = Directory.GetFiles(CheckPath(path))
            Array.Sort(entries, StringComparer.Ordinal)
            for entry in entries { Load(entry, "SSL_CERT_DIR", paths, certificates, warn) }
        } catch (error Exception) when (IsLoadFailure(error)) { warn("SSL_CERT_DIR") }
    }

    private func Load(path string, key string, paths HashSet[string], certificates HashSet[string], warn Action[string]) {
        let bundle = X509Certificate2Collection()
        try {
            let fullPath = CheckPath(path)
            if !paths.Add(fullPath) { return }
            bundle.ImportFromPemFile(fullPath)
            if bundle.Count == 0 { warn(key) }
            for certificate X509Certificate2 in bundle {
                if !IsDenied(certificate) && certificates.Add(certificate.GetCertHashString(HashAlgorithmName.SHA256)) {
                    roots.Add(certificate.RawData)
                }
            }
        } catch (error Exception) when (IsLoadFailure(error)) {
            warn(key)
        } finally {
            for certificate X509Certificate2 in bundle { certificate.Dispose() }
        }
    }

    private func CheckPath(path string) string {
        if offline && HasRemotePrefix(path) { throw IOException() }
        let fullPath = Path.GetFullPath(path)
        if !offline || !OperatingSystem.IsWindows() { return fullPath }
        if HasRemotePrefix(fullPath) { throw IOException() }
        let root = Path.GetPathRoot(fullPath)!!
        let kind = DriveInfo(root).DriveType
        if kind != DriveType.Fixed && kind != DriveType.Removable && kind != DriveType.CDRom && kind != DriveType.Ram {
            throw IOException()
        }
        // Inspect from the drive root down; do not traverse a junction or symlink.
        var current = root
        for component in fullPath.Substring(root.Length).Split(Path.DirectorySeparatorChar, StringSplitOptions.RemoveEmptyEntries) {
            current = Path.Combine(current, component)
            if (File.GetAttributes(current) & FileAttributes.ReparsePoint) != 0 { throw IOException() }
        }
        return fullPath
    }

    private func HasRemotePrefix(path string) bool ->
        path.Length >= 2 && (path[0] == '/' || path[0] == '\\') && (path[1] == '/' || path[1] == '\\')

    private func IsLoadFailure(error Exception) bool ->
        error is IOException || error is UnauthorizedAccessException || error is ArgumentException ||
        error is NotSupportedException || error is CryptographicException

    private func IsDenied(certificate X509Certificate2) bool ->
        Convert.ToHexString(SHA256.HashData(certificate.PublicKey.ExportSubjectPublicKeyInfo())) == denied

    internal func Configure(options SslClientAuthenticationOptions) {
        // Do not let platform chain building initiate ungated AIA downloads.
        options.CertificateChainPolicy = X509ChainPolicy{
            DisableCertificateDownloads: true, RevocationMode: X509RevocationMode.NoCheck
        }
        options.RemoteCertificateValidationCallback = Validate
    }

    internal func Validate(sender object, certificate X509Certificate?, platform X509Chain?, errors SslPolicyErrors) bool {
        if (errors & ~SslPolicyErrors.RemoteCertificateChainErrors) != SslPolicyErrors.None ||
            certificate == nil || platform == nil { return false }
        let leaf = X509Certificate2(certificate)
        using let ownedLeaf = leaf
        if IsDenied(leaf) || HasDeniedRoot(platform) { return false }
        if !replaceSystem && errors == SslPolicyErrors.None { return true }
        if roots.Count == 0 { return false }

        using let chain = X509Chain()
        let policy = chain.ChainPolicy
        policy.TrustMode = X509ChainTrustMode.CustomRootTrust
        policy.DisableCertificateDownloads = true
        policy.RevocationMode = X509RevocationMode.NoCheck
        let _ = policy.ApplicationPolicy.Add(Oid("1.3.6.1.5.5.7.3.1"))
        for element X509ChainElement in platform.ChainElements {
            let _ = policy.ExtraStore.Add(element.Certificate)
        }
        policy.ExtraStore.AddRange(platform.ChainPolicy.ExtraStore)
        try {
            for bytes in roots { let _ = policy.CustomTrustStore.Add(X509CertificateLoader.LoadCertificate(bytes)) }
            return chain.Build(leaf) && !HasDeniedRoot(chain)
        } finally {
            for root X509Certificate2 in policy.CustomTrustStore { root.Dispose() }
        }
    }

    private func HasDeniedRoot(chain X509Chain) bool {
        for element X509ChainElement in chain.ChainElements {
            if IsDenied(element.Certificate) { return true }
        }
        return false
    }
}
