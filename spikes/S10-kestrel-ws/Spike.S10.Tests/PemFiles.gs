package Spike.S10.Tests

import System
import System.IO
import System.Net
import System.Security.Cryptography
import System.Security.Cryptography.X509Certificates

class PemFiles : IDisposable {
    private let directory string
    public prop Args []string
    public prop Leaf string
    public prop Issuer string

    public init() {
        let start = DateTimeOffset.UtcNow.AddDays(-1)
        using let rootKey = ECDsa.Create(ECCurve.NamedCurves.nistP256)
        let rootRequest = CertificateRequest("CN=Spike Root", rootKey, HashAlgorithmName.SHA256)
        rootRequest.CertificateExtensions.Add(X509BasicConstraintsExtension(true, false, 0, true))
        using let root = rootRequest.CreateSelfSigned(start, start.AddDays(7))

        using let caKey = ECDsa.Create(ECCurve.NamedCurves.nistP256)
        let caRequest = CertificateRequest("CN=Spike Intermediate", caKey, HashAlgorithmName.SHA256)
        caRequest.CertificateExtensions.Add(X509BasicConstraintsExtension(true, false, 0, true))
        using let caPublic = caRequest.Create(root, start, start.AddDays(5), RandomNumberGenerator.GetBytes(16))
        using let ca = caPublic.CopyWithPrivateKey(caKey)
        Issuer = ca.Thumbprint

        using let key = ECDsa.Create(ECCurve.NamedCurves.nistP256)
        let request = CertificateRequest("CN=Spike PEM", key, HashAlgorithmName.SHA256)
        let names = SubjectAlternativeNameBuilder()
        names.AddIpAddress(IPAddress.Loopback)
        request.CertificateExtensions.Add(names.Build())
        using let leaf = request.Create(ca, start, start.AddDays(3), RandomNumberGenerator.GetBytes(16))
        Leaf = leaf.Thumbprint

        directory = Path.Combine(AppContext.BaseDirectory, "pem-${Guid.NewGuid():N}")
        if OperatingSystem.IsWindows() {
            let _ = Directory.CreateDirectory(directory)
        } else {
            let _ = Directory.CreateDirectory(directory, UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute)
        }
        let chain = Path.Combine(directory, "chain.pem")
        let privateKey = Path.Combine(directory, "key.pem")
        Args = []string{"--tls-cert", chain, "--tls-key", privateKey}
        try {
            File.WriteAllText(chain, leaf.ExportCertificatePem() + "\n" + ca.ExportCertificatePem())
            File.WriteAllText(privateKey, key.ExportPkcs8PrivateKeyPem())
        } catch (Exception) {
            Dispose()
            rethrow
        }
    }

    public func Dispose() {
        Directory.Delete(directory, true)
    }
}
