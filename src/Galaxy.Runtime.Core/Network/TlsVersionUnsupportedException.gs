package Galaxy.Runtime.Core

import Galaxy.Base.Network
import Galaxy.Base.Strings
import System
import System.Net.Http
import System.Security.Authentication
import System.Security.Cryptography

internal sealed class TlsVersionUnsupportedException() : AuthenticationException(InterfaceStrings.Format(StringKeys.S13_005)) {
    internal func ToTransportFailure() TransportFailure ->
        TransportFailure(TransportFailureKind.TlsVersionUnsupported, Message, nil, true)

    shared {
        internal const ErrorCode string = "tls_version_unsupported"

        internal func FromHandshake(error HttpRequestException) TlsVersionUnsupportedException? {
            let openSsl = OperatingSystem.IsLinux() && error.HttpRequestError == HttpRequestError.SecureConnectionError
            var cause = error.InnerException
            while cause != nil {
                if cause is TlsVersionUnsupportedException version { return version }
                if openSsl && cause is CryptographicException && IsOpenSslProtocolVersionAlert(cause.HResult) {
                    return TlsVersionUnsupportedException()
                }
                cause = cause.InnerException
            }
            return nil
        }

        private func IsOpenSslProtocolVersionAlert(code int32) bool {
            // .NET carries the packed OpenSSL error in HResult. Match ERR_LIB_SSL (20) and
            // SSL_R_TLSV1_ALERT_PROTOCOL_VERSION (1070); 1.x also packs a function number.
            return code == 0x0A00042E || (uint32(code) & 0xFF000FFFU) == 0x1400042EU
        }
    }
}
