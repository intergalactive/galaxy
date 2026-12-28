package Galaxy.Runtime.Core

import System
import System.IO
import System.Net
import System.Net.Http
import System.Net.Sockets
import System.Threading
import System.Threading.Tasks

internal sealed class ProviderUploadTimeoutException : TimeoutException("Provider HTTP request upload timed out.") {
    shared {
        internal func IsWriteTimeout(error Exception) bool {
            var cause Exception? = error
            while cause != nil {
                if cause is OperationCanceledException { return false }
                if cause is ProviderUploadTimeoutException { return true }
                cause = cause.InnerException
            }
            return false
        }
    }
}

internal sealed class ProviderUploadContent(bytes ReadOnlyMemory[uint8]) : HttpContent {
    protected override func TryComputeLength(out length int64) bool {
        length = bytes.Length
        return true
    }

    protected override func SerializeToStreamAsync(stream Stream, context TransportContext?) Task ->
        SerializeToStreamAsync(stream, context, CancellationToken.None)

    protected override async func SerializeToStreamAsync(stream Stream, context TransportContext?,
                                                         token CancellationToken) Task {
        try {
            await stream.WriteAsync(bytes, token).ConfigureAwait(false)
        } catch (error Exception) when (!token.IsCancellationRequested && IsExplicitTimeout(error)) {
            throw ProviderUploadTimeoutException()
        }
    }

    private func IsExplicitTimeout(error Exception) bool {
        var cause Exception? = error
        while cause != nil {
            if cause is OperationCanceledException { return false }
            if cause is TimeoutException || (cause is SocketException socket && socket.SocketErrorCode == SocketError.TimedOut) {
                return true
            }
            cause = cause.InnerException
        }
        return false
    }
}
