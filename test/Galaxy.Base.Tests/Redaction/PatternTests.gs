package Galaxy.Base.Tests.Redaction

import Galaxy.Base.Redaction
import System
import Xunit

public class PatternTests {
    private let filter RedactionFilter = RedactionFilter(TimeProvider.System)

    private func Check(positive string, miss string) {
        Assert.Equal("safe ****** end", filter.Redact("safe $positive end"))
        Assert.Equal(miss, filter.Redact(miss))
    }

    @Fact
    public func FixedBodiesCanBeAdjacentWithoutAcceptingOverlongRuns() {
        let github = "ghp_" + String('x', 36)
        let device = "galaxyrd_" + String('y', 43)
        let pat = "github_pat_" + String('n', 82)
        for token in []string{github, device, pat} {
            Assert.Equal("************", filter.Redact(token + token))
            Assert.Equal(token + "z", filter.Redact(token + "z"))
            Assert.Equal(token + "ghp_short", filter.Redact(token + "ghp_short"))
        }
        Assert.Equal("******************", filter.Redact(github + device + pat))
        Assert.Equal("************", filter.Redact(github + "Bearer opaque"))
        Assert.Equal("************", filter.Redact(pat + String('A', 76) + "APIM12345Q=="))
    }

    @Fact
    public func JwtPrefixesRequireSegmentsAndCredentialsRequireAnArgument() {
        for prefix in []string{"eyJ0eXAiOi", "eyJhbGciOi", "eyJ4NXQiOi", "eyJraWQiOi"} {
            Check(prefix + "Aa.b-c._d", prefix + "Aa.b-c")
        }
        Check("bEaReR abc.def+g/h==", "Bearer;")
        Check("Password=abc", "Password=")
        Check("pWd='value with spaces'", "Pwd:")
        Check("-Password \"value with spaces\"", "-PasswordHint value")
        Check("-PWD:abcdef", "-pwd")
        Check("x-ghcr-signature=abcdef", "x-ghcr-signature=")
    }

    @Fact
    public func NestedQuotedPasswordCanClosePastTheOuterPassword() {
        let value = "Password='prefix Pwd=\"inside' outside\""
        Assert.Equal("******;next", filter.Redact(value + ";next"))
    }

    @Fact
    public func NestedPasswordUsingTheSameQuoteCanClosePastTheOuterPassword() {
        for quote in []string{"\"", "'"} {
            let nested = "Pwd=${quote}${quote}${quote}secret$quote"
            Assert.Equal("******;next", filter.Redact("Password=$quote" + nested + ";next"))
        }
    }

    @Fact
    public func GithubRegistryAndDeviceTokenShapes() {
        Check("v1." + String('f', 40), "v1." + String('g', 40))
        for prefix in []string{"ghp_", "gho_", "ghu_", "ghs_", "ghr_", "npm_"} {
            Check(prefix + String('9', 36), prefix + String('9', 35))
        }
        Check("github_pat_" + String('X', 22) + "_" + String('y', 59), "github_pat_" + String('x', 81))
        Check("oy2" + String('a', 43), "oy2" + String('a', 42) + "8")
        Check("OY2" + String('Z', 43), "OY2" + String('Z', 42) + "1")
        Check("galaxyrd_-" + String('_', 41) + "Q", "galaxyrd_" + String('_', 42))
    }

    @Fact
    public func EntraAndFixedAzureFamiliesRequireSignatureOffsetAlphabetAndSuffix() {
        Check("a-b7Q~" + String('q', 31), "a-b7Q~" + String('q', 30))
        Check("_ab8Q~" + String('q', 34), "_ab8Q~" + String('q', 33))
        for sig in []string{"APIM", "ACDb", "+ASt", "+ABa", "+AMC"} {
            let body = String('A', 76) + sig
            Check(body + "ab+/8g==", body + "ab+/8b==")
        }
        let function = String('x', 44) + "AzFu"
        Check(function + "-123_Q==", function + "+123_Q==")
        let search = String('s', 42) + "AzSe"
        Check(search + "D123ab", search + "E123ab")
        let container = String('r', 42) + "+ACR"
        Check(container + "A1+3/b", container + "Z1+3/b")
        for sig in []string{"AzCa", "AIoT", "+ASb", "+AEh", "+ARm", "AZEG"} {
            let body = String('B', 33) + sig
            Check(body + "Pab+/8=", body + "Qab+/8=")
        }
    }

    @Fact
    public func AnnotatedAzureKeysAndSasSignatures() {
        for provider in []string{"AZAC", "AZCS", "ACOG"} {
            let body = String('X', 52) + "JQQJ99aA" + String('y', 16) + provider + "0000"
            Check(body, body.Replace("99aA", "99aZ"))
            Check(body + "12==", body.Replace("JQQJ", "JQQK") + "12==")
        }
        for name in []string{"sig=", "dsas_secret="} {
            let chars = String('X', 43)
            Assert.Equal("?******&n=1", filter.Redact("?$name$chars%3D&n=1"))
            Assert.Equal("******", filter.Redact("$name$chars="))
            Assert.Equal("$name$chars", filter.Redact("$name$chars"))
        }
    }
}
