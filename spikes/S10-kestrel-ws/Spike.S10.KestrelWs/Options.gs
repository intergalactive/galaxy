package Spike.S10.KestrelWs

import System
import System.Collections.Generic

class Options {
    private let origins HashSet[string] = HashSet[string](StringComparer.OrdinalIgnoreCase)
    public prop CertPath string?
    public prop KeyPath string?
    public prop PublicUrl Uri?
    public prop Probe bool

    public init(args[]string) {
        var i = 0
        while i < args.Length {
            let flag = args[i]
            i++
            if flag == "--keepalive-probe" {
                Probe = true
                continue
            }
            if i == args.Length {
                throw ArgumentException("Missing option value")
            }
            let value = args[i]
            i++
            switch flag {
                case "--tls-cert" { CertPath = value }
                case "--tls-key" { KeyPath = value }
                case "--public-url" { PublicUrl = Uri(value, UriKind.Absolute) }
                case "--ws-allowed-origin" {
                    let origin = Uri(value, UriKind.Absolute)
                    if !origin.IsWellFormedOriginalString() ||
                       (origin.Scheme != "https" && origin.Scheme != "http") ||
                       origin.UserInfo.Length != 0 || origin.PathAndQuery != "/" || origin.Fragment.Length != 0 {
                        throw ArgumentException("Expected an HTTP or HTTPS origin")
                    }
                    let _ = origins.Add(origin.GetLeftPart(UriPartial.Authority))
                    if origin.IsDefaultPort {
                        let _ = origins.Add("${origin.Scheme}://${origin.Host}:${origin.Port}")
                    }
                }
                default { throw ArgumentException("Unknown option") }
            }
        }
        if (CertPath == nil) != (KeyPath == nil) {
            throw ArgumentException("--tls-cert and --tls-key must be supplied together")
        }
    }

    public func Allows(origin string) bool -> origins.Contains(origin)
}
