package Galaxy.Runtime.Core

import System
import System.Runtime.InteropServices
import System.Security.Cryptography.X509Certificates

internal shared class AppleCachedRevocation {
    private const UseAnyRevocationMethod uint32 = 3
    private const RevocationNetworkAccessDisabled uint32 = 1U << 4

    internal func WithFetchDisabled(trust nint, disable Func[nint, uint8, int32], inspect Func[nint, bool]) bool ->
        trust != IntPtr.Zero && disable(trust, 0) == 0 && inspect(trust)

    internal func AcceptsPeer(trust nint, host string, roots FetchTrustRoots) bool ->
        WithFetchDisabled(trust, SecTrustSetNetworkFetchAllowed, peer -> InspectPeer(peer, host, roots))

    private func InspectPeer(trust nint, host string, roots FetchTrustRoots) bool {
        // Even counting the native peer certificates can evaluate this trust.
        let count = SecTrustGetCertificateCount(trust)
        if count <= 0 { return false }
        let peer = X509Certificate2Collection()
        try {
            for i in 0 ... int32(count) {
                let certificate = SecTrustGetCertificateAtIndex(trust, nint(i))
                if certificate == IntPtr.Zero { return false }
                let _ = peer.Add(X509Certificate2(certificate))
            }
            return roots.ValidateApplePeer(peer, host, chain -> Accepts(chain, trust))
        } finally {
            for certificate X509Certificate2 in peer { certificate.Dispose() }
        }
    }

    internal func Accepts(chain X509Chain, peerTrust nint = default(nint)) bool {
        let elements = chain.ChainElements
        if elements.Count == 0 { return false }
        let certificates = [elements.Count]nint
        for i in 0 ... certificates.Length {
            certificates[i] = elements[i].Certificate.Handle
        }
        using let basic = OwnedReference(SecPolicyCreateBasicX509())
        using let revocation = OwnedReference(SecPolicyCreateRevocation(nuint(UseAnyRevocationMethod | RevocationNetworkAccessDisabled)))
        if basic.Handle == IntPtr.Zero || revocation.Handle == IntPtr.Zero { return false }
        using let policies = MakeArray([]nint{basic.Handle, revocation.Handle})
        using let presented = MakeArray(certificates)
        // Check the path already accepted by managed validation, not an alternate system path.
        using let anchor = MakeArray([]nint{certificates[certificates.Length - 1]})
        if policies.Handle == IntPtr.Zero || presented.Handle == IntPtr.Zero || anchor.Handle == IntPtr.Zero { return false }
        try {
            if peerTrust != IntPtr.Zero {
                // Preserve stapled evidence, supplying intermediates only the managed builder had.
                using let intermediates = if certificates.Length > 2 {
                    MakeArray(certificates.AsSpan(1, certificates.Length - 2).ToArray())
                } else { nil }
                if SecTrustSetPolicies(peerTrust, policies.Handle) != 0 ||
                    !WithFetchDisabled(peerTrust, SecTrustSetNetworkFetchAllowed, trust ->
                        (intermediates == nil || (intermediates.Handle != IntPtr.Zero &&
                            SecTrustAddToInputCertificates(trust, intermediates.Handle) == 0)) &&
                        Evaluate(trust, anchor.Handle)) { return false }
            }
            let status = SecTrustCreateWithCertificates(presented.Handle, policies.Handle, out let handle)
            using let trust = OwnedReference(handle)
            return status == 0 && WithFetchDisabled(trust.Handle, SecTrustSetNetworkFetchAllowed,
                value -> Evaluate(value, anchor.Handle))
        } finally {
            GC.KeepAlive(elements)
        }
    }

    private func Evaluate(trust nint, anchor nint) bool ->
        SecTrustSetAnchorCertificates(trust, anchor) == 0 && SecTrustEvaluateWithError(trust, IntPtr.Zero) != 0

    private func MakeArray(values []nint) OwnedReference ->
        OwnedReference(CFArrayCreate(IntPtr.Zero, values, nint(values.Length), IntPtr.Zero))

    @DllImport("/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation")
    private func CFArrayCreate(allocator nint, values []nint, count nint, callbacks nint) nint;

    @DllImport("/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation")
    private func CFRelease(handle nint);

    @DllImport("/System/Library/Frameworks/Security.framework/Security")
    private func SecPolicyCreateBasicX509() nint;

    @DllImport("/System/Library/Frameworks/Security.framework/Security")
    private func SecPolicyCreateRevocation(flags nuint) nint;

    @DllImport("/System/Library/Frameworks/Security.framework/Security")
    private func SecTrustCreateWithCertificates(certificates nint, policies nint, out trust nint) int32;

    @DllImport("/System/Library/Frameworks/Security.framework/Security")
    private func SecTrustSetNetworkFetchAllowed(trust nint, allowFetch uint8) int32;

    @DllImport("/System/Library/Frameworks/Security.framework/Security")
    private func SecTrustSetPolicies(trust nint, policies nint) int32;

    @DllImport("/System/Library/Frameworks/Security.framework/Security")
    private func SecTrustAddToInputCertificates(trust nint, certificates nint) int32;

    @DllImport("/System/Library/Frameworks/Security.framework/Security")
    private func SecTrustGetCertificateCount(trust nint) nint;

    @DllImport("/System/Library/Frameworks/Security.framework/Security")
    private func SecTrustGetCertificateAtIndex(trust nint, index nint) nint;

    @DllImport("/System/Library/Frameworks/Security.framework/Security")
    private func SecTrustSetAnchorCertificates(trust nint, anchors nint) int32;

    @DllImport("/System/Library/Frameworks/Security.framework/Security")
    private func SecTrustEvaluateWithError(trust nint, error nint) uint8;

    private sealed class OwnedReference(handle nint) : IDisposable {
        internal let Handle nint = handle

        public func Dispose() {
            if Handle != IntPtr.Zero { CFRelease(Handle) }
        }
    }
}
