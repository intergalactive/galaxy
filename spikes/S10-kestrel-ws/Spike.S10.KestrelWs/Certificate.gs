package Spike.S10.KestrelWs

import System
import System.Collections.Generic
import System.Net
import System.Security.Cryptography
import System.Security.Cryptography.X509Certificates

class Certificate : IDisposable {
    public prop Leaf X509Certificate2
    public prop Chain X509Certificate2Collection

    public init(options Options, clock TimeProvider) {
        Chain = X509Certificate2Collection()
        if let path = options.CertPath {
            Leaf = ForServer(X509Certificate2.CreateFromPemFile(path, options.KeyPath!!))
            Chain.ImportFromPemFile(path)
            Chain[0].Dispose()
            Chain.RemoveAt(0)
            return
        }

        let host = Dns.GetHostName()
        using let key = ECDsa.Create(ECCurve.NamedCurves.nistP256)
        let request = CertificateRequest("CN=galaxy-$host", key, HashAlgorithmName.SHA256)
        let names = HashSet[string](StringComparer.OrdinalIgnoreCase)
        let _ = names.Add("localhost")
        let _ = names.Add(host)
        let _ = names.Add(IPAddress.Loopback.ToString())
        let _ = names.Add(IPAddress.IPv6Loopback.ToString())
        if let url = options.PublicUrl {
            let _ = names.Add(url.IdnHost)
        }
        let san = SubjectAlternativeNameBuilder()
        for name in names {
            if IPAddress.TryParse(name, out let address) {
                san.AddIpAddress(address)
            } else {
                san.AddDnsName(name)
            }
        }
        request.CertificateExtensions.Add(san.Build())
        let now = clock.GetUtcNow()
        Leaf = ForServer(request.CreateSelfSigned(now, now.AddDays(397)))
    }

    private func ForServer(leaf X509Certificate2) X509Certificate2 {
        if !OperatingSystem.IsWindows() {
            return leaf
        }
        // Schannel requires a key container rather than an ephemeral private key.
        using let ephemeral = leaf
        let pfx = ephemeral.ExportPkcs12(Pkcs12ExportPbeParameters.Default, "")
        try {
            return X509CertificateLoader.LoadPkcs12(pfx, "")
        } finally {
            Array.Clear(pfx)
        }
    }

    public func Dispose() {
        Leaf.Dispose()
        for cert in Chain {
            cert.Dispose()
        }
    }
}
