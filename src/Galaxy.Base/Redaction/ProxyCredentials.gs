package Galaxy.Base.Redaction

import Galaxy.Base.Configuration
import System
import System.Text

internal sealed class ProxyCredentials {
    shared {
        internal func FromUrl(value string?) ProxyCredentials? {
            if value != nil && Uri.TryCreate(EnvironmentKnobRegistry.NormalizeProxyUrl(value), UriKind.Absolute, out let url) &&
                url.UserInfo.Length != 0 { return ProxyCredentials(url.UserInfo) }
            return nil
        }
    }

    private let raw string
    private let rawUser string
    private let rawPassword string
    private let user string
    private let password string
    private let encoded string

    internal init(userInfo string) {
        raw = userInfo
        let colon = userInfo.IndexOf(':')
        rawUser = if colon < 0 { userInfo } else { userInfo.Substring(0, colon) }
        rawPassword = if colon < 0 { "" } else { userInfo.Substring(colon + 1) }
        user = Uri.UnescapeDataString(rawUser)
        password = Uri.UnescapeDataString(rawPassword)
        encoded = Convert.ToBase64String(Encoding.UTF8.GetBytes(user + ":" + password))
    }

    internal prop Authorization string -> "Basic " + encoded

    internal func Register(register Action[string]) {
        for value in []string{raw, user, password, encoded} { if value.Length != 0 { register(value) } }
        if rawUser != user { register(rawUser) }
        if rawPassword != password { register(rawPassword) }
    }
}
