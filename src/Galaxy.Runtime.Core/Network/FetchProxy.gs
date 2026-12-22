package Galaxy.Runtime.Core

import Galaxy.Base.Configuration
import System
import System.Threading
import System.Threading.Tasks

// No result defers to the environment; a result with no proxy is an explicit DIRECT route.
internal data class FetchProxyRoute(Proxy Uri?)
internal data class FetchProxyContext(Target Uri, Environment FetchProxyEnvironment, Policy ProxyMode, Owner FetchOwner)

internal sealed class FetchProxyConfigurationException(message string) : InvalidOperationException(message)

internal data class FetchProxyEnvironment(HttpProxy string?, HttpsProxy string?, NoProxy string?) {
    shared {
        internal func Capture(read Func[string, string?]) FetchProxyEnvironment ->
            FetchProxyEnvironment(Pick(read, "http_proxy", "HTTP_PROXY"),
                Pick(read, "https_proxy", "HTTPS_PROXY"), Pick(read, "no_proxy", "NO_PROXY"))

        private func Pick(read Func[string, string?], lower string, upper string) string? {
            let value = read(lower)
            return if string.IsNullOrWhiteSpace(value) { read(upper) } else { value }
        }
    }
}

internal shared class FetchProxy {
    internal async func SelectAsync(context FetchProxyContext,
                         resolve Func[FetchProxyContext, CancellationToken, ValueTask[FetchProxyRoute?]]?,
                         cancellation CancellationToken) ValueTask[Uri?] {
        if NetworkAdmission.IsLoopback(NetworkAdmission.Normalize(context.Target.IdnHost)) { return nil }
        if resolve != nil {
            if let route = await resolve(context, cancellation).ConfigureAwait(false) { return route.Proxy }
        }
        let env = context.Environment
        let variable = if !string.IsNullOrWhiteSpace(env.HttpsProxy) { "HTTPS_PROXY" }
            else if !string.IsNullOrWhiteSpace(env.HttpProxy) { "HTTP_PROXY" } else { nil }
        if variable != nil { throw FetchProxyConfigurationException("Proxy routing for $variable is not available.") }
        if context.Policy == ProxyMode.Ambient { throw FetchProxyConfigurationException("Ambient proxy routing is not available.") }
        return nil
    }
}
