package Galaxy.Runtime.Core

import System
import System.Runtime.InteropServices
import System.Security.Cryptography.X509Certificates

internal shared class AppleCachedRevocation {
    private const UseAnyRevocationMethod uint32 = 3
    private const RevocationNetworkAccessDisabled uint32 = 1U << 4

    internal func Accepts(chain X509Chain) bool {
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
        let status = SecTrustCreateWithCertificates(presented.Handle, policies.Handle, out let handle)
        using let trust = OwnedReference(handle)
        if status != 0 || trust.Handle == IntPtr.Zero { return false }
        try {
            if SecTrustSetNetworkFetchAllowed(trust.Handle, 0) != 0 ||
                SecTrustSetAnchorCertificates(trust.Handle, anchor.Handle) != 0 { return false }
            return SecTrustEvaluateWithError(trust.Handle, IntPtr.Zero) != 0
        } finally {
            GC.KeepAlive(elements)
        }
    }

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
