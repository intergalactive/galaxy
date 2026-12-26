# ADR-0134: Classify only confirmed outbound TLS version rejections

- **Status:** Accepted
- **Date:** 2026-12-25

## Decision

Classify the explicit peer `protocol_version` alert. On macOS, use
[`errSSLPeerProtocolVersion`](https://github.com/apple-oss-distributions/coreTLS/blob/main/lib/sslAlertMessage.c)
from the existing Secure Transport handshake. On Linux, match the OpenSSL
alert reason [.NET carries in `HResult`](https://github.com/dotnet/runtime/blob/main/src/libraries/Common/src/Interop/Unix/System.Security.Cryptography.Native/Interop.ERR.cs).
On Windows, [Schannel's `SEC_E_UNSUPPORTED_FUNCTION`](https://learn.microsoft.com/en-us/windows/win32/secauthn/initializesecuritycontext--schannel)
is not specific to TLS versions, so leave it unchanged. Do not infer a
version rejection from generic negotiation errors, certificate failures,
timeouts or closed streams.

Keep the no-download trust policy. The classified error is a terminal
transport failure, not a retryable connection error or a fallback trigger.
Fetch does not switch backends. The run emits a `query` error with
`tls_version_unsupported` and S13-005. Galaxy links are unchanged.
