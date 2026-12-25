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
    internal let Fingerprint string

    internal init(read Func[string, string?], warn Action[string], denied string = EmSignG3) {
        this.denied = denied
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
        // The hashes are fixed-width hex, so concatenation has unambiguous boundaries.
        using let hash = IncrementalHash.CreateHash(HashAlgorithmName.SHA256)
        hash.AppendData([]uint8{if replaceSystem { 1 } else { 0 }})
        let ordered = List[string](certificates)
        ordered.Sort(StringComparer.Ordinal)
        for fingerprint in ordered { hash.AppendData(Convert.FromHexString(fingerprint)) }
        Fingerprint = Convert.ToHexString(hash.GetHashAndReset())
    }

    private func LoadDirectory(path string, paths HashSet[string], certificates HashSet[string], warn Action[string]) {
        try {
            let entries = LocalWorkspaceFiles.Instance.ListHostFiles(path)
            Array.Sort(entries, StringComparer.Ordinal)
            for entry in entries { Load(entry, "SSL_CERT_DIR", paths, certificates, warn) }
        } catch (error Exception) when (IsLoadFailure(error)) { warn("SSL_CERT_DIR") }
    }

    private func Load(path string, key string, paths HashSet[string], certificates HashSet[string], warn Action[string]) {
        let bundle = X509Certificate2Collection()
        try {
            if !paths.Add(path) { return }
            bundle.ImportFromPem(LocalWorkspaceFiles.Instance.ReadHostText(path).AsSpan())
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

    private func IsLoadFailure(error Exception) bool ->
        error is IOException || error is UnauthorizedAccessException || error is ArgumentException ||
        error is NotSupportedException || error is CryptographicException

    private func IsDenied(certificate X509Certificate2) bool ->
        Convert.ToHexString(SHA256.HashData(certificate.PublicKey.ExportSubjectPublicKeyInfo())) == denied

    internal func Configure(options SslClientAuthenticationOptions) {
        options.CertificateChainPolicy = NewChainPolicy()
        options.RemoteCertificateValidationCallback = Validate
    }

    private func NewChainPolicy() X509ChainPolicy ->
        X509ChainPolicy{
            DisableCertificateDownloads: true,
            // .NET's Apple chain backend enables network access even in Offline mode.
            RevocationMode: if OperatingSystem.IsMacOS() { X509RevocationMode.NoCheck } else { X509RevocationMode.Offline },
            VerificationFlags: X509VerificationFlags.IgnoreEndRevocationUnknown |
                X509VerificationFlags.IgnoreCertificateAuthorityRevocationUnknown | X509VerificationFlags.IgnoreRootRevocationUnknown
        }

    internal func HasKnownRevocation(statuses []X509ChainStatus) bool {
        for status in statuses {
            if (status.Status & X509ChainStatusFlags.Revoked) != X509ChainStatusFlags.NoError { return true }
        }
        return false
    }

    private func CheckAcceptedChain(chain X509Chain) bool ->
        !HasKnownRevocation(chain.ChainStatus) && (!OperatingSystem.IsMacOS() || AppleCachedRevocation.Accepts(chain))

    internal func ValidateApplePeer(peer X509Certificate2Collection, host string, accept Func[X509Chain, bool]) bool {
        let leaf = peer[0]
        if !leaf.MatchesHostname(host.TrimEnd('.'), true, true) { return false }
        using let platform = X509Chain()
        let policy = NewChainPolicy()
        let _ = policy.ApplicationPolicy.Add(Oid("1.3.6.1.5.5.7.3.1"))
        for i in 1 ... peer.Count { let _ = policy.ExtraStore.Add(peer[i]) }
        platform.ChainPolicy = policy
        let trusted = platform.Build(leaf)
        return ValidateChain(leaf, platform, trusted, accept)
    }

    internal func Validate(sender object, certificate X509Certificate?, platform X509Chain?, errors SslPolicyErrors) bool {
        if (errors & ~SslPolicyErrors.RemoteCertificateChainErrors) != SslPolicyErrors.None ||
            certificate == nil || platform == nil { return false }
        let peer = certificate as X509Certificate2
        using let ownedLeaf = if peer == nil { X509Certificate2(certificate) } else { nil }
        let leaf = peer ?? ownedLeaf!!
        return ValidateChain(leaf, platform, errors == SslPolicyErrors.None, CheckAcceptedChain)
    }

    private func ValidateChain(leaf X509Certificate2, platform X509Chain, trusted bool, accept Func[X509Chain, bool]) bool {
        if IsDenied(leaf) || HasDeniedRoot(platform) || HasKnownRevocation(platform.ChainStatus) { return false }
        if !replaceSystem && trusted { return accept(platform) }
        if roots.Count == 0 { return false }

        using let chain = X509Chain()
        let policy = NewChainPolicy()
        chain.ChainPolicy = policy
        policy.TrustMode = X509ChainTrustMode.CustomRootTrust
        let _ = policy.ApplicationPolicy.Add(Oid("1.3.6.1.5.5.7.3.1"))
        for element X509ChainElement in platform.ChainElements {
            let _ = policy.ExtraStore.Add(element.Certificate)
        }
        policy.ExtraStore.AddRange(platform.ChainPolicy.ExtraStore)
        try {
            for bytes in roots { let _ = policy.CustomTrustStore.Add(X509CertificateLoader.LoadCertificate(bytes)) }
            return chain.Build(leaf) && !HasDeniedRoot(chain) && !HasKnownRevocation(chain.ChainStatus) && accept(chain)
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
