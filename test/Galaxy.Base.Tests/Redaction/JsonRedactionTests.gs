package Galaxy.Base.Tests.Redaction

import Galaxy.Base.Protocol
import Galaxy.Base.Redaction
import System
import System.Text
import System.Text.Json
import Xunit

public class JsonRedactionTests {
    private let filter RedactionFilter = RedactionFilter(TimeProvider.System)

    private func Quote(value string) string -> "\"${JsonEncodedText.Encode(value)}\""

    private func Extract(json string) string {
        using let doc = JsonDocument.Parse(json)
        return doc.RootElement.GetProperty("text").GetString()!!
    }

    private func Wrap(text string) string -> "{\"text\":${Quote(text)}}"

    private func Fields(json string) string {
        using let doc = JsonDocument.Parse(json)
        let fields = StringBuilder()
        for field in doc.RootElement.EnumerateObject() {
            let _ = fields.Append(field.Name).Append('=').Append(field.Value.GetString()).Append(';')
        }
        return fields.ToString()
    }

    @Fact
    public func StructuralRedactionPreservesDeeplyNestedOpaqueNames() {
        using let lease = filter.Register("sensitive")
        let prefix = "{\"\\uD800\":["
        let suffix = ",{}],\"keep\":1e+02}"
        var input = "{\"\\udfff\":\"sensitive\",\"HTTP_PROXY\":\"user:password@proxy.example\"}"
        var expected = "{\"\\udfff\":\"******\",\"HTTP_PROXY\":\"http://******@proxy.example\"}"
        let levels = (Limits.MaxJsonNestingDepth - 2) / 2
        for i in 0 ... levels {
            input = prefix + input + suffix
            expected = prefix + expected + suffix
        }
        let payload = JsonElement.Parse("{\"root\":$input}", JsonDocumentOptions{MaxDepth: Limits.MaxJsonNestingDepth})
        Assert.Equal("{\"root\":$expected}", filter.RedactJsonValues(payload).GetRawText())
    }

    @Theory
    @InlineData("hidden")
    @InlineData("\\u0068idden")
    public func StructuralRedactionRejectsSecretsInOpaqueNames(secret string) {
        using let lease = filter.Register(secret)
        let payload = JsonElement.Parse("{\"outer\":{\"\\ud800\\u0068idden\":false}}")
        let _ = Assert.Throws[JsonException](() -> filter.RedactJsonValues(payload))
    }

    @Fact
    public func RepeatedProxyAssignmentsScanTheUnhandledValueOnlyOnce() {
        let value = StringBuilder()
        for i in 0 ... 9999 { let _ = value.Append("HTTP_PROXY=") }
        let unhandled = value.Append("none").ToString()
        let prefix = "HTTP_PROXY=$unhandled "
        let input = prefix + "https://user:password@proxy.example"
        Assert.Equal(unhandled.Length, ProxyLogRedaction.Scan(input, RedactionPass(), 0))
        Assert.Equal(prefix + "https://******@proxy.example", filter.RedactLogText(input))
    }

    // With no '@' after the '&', masking already ends before later parameters.
    @Theory
    @InlineData("https://outer.example/?https_proxy=http://user:canary@proxy.example&q=keep",
        "https://outer.example/?https_proxy=http://******@proxy.example&q=keep")
    @InlineData("https://outer.example/?a=1&HTTP_PROXY=http://u:canary@proxy.example:3128&next=1&z=2",
        "https://outer.example/?a=1&HTTP_PROXY=http://******@proxy.example:3128&next=1&z=2")
    @InlineData("https://outer.example/?https_proxy=http://u%40corp:canary@proxy.example&q=keep",
        "https://outer.example/?https_proxy=http://******@proxy.example&q=keep")
    @InlineData("https://outer.example/?https_proxy=http://u:canary@[::1]:3128&q=keep",
        "https://outer.example/?https_proxy=http://******@[::1]:3128&q=keep")
    @InlineData("https://outer.example/?https_proxy=u:canary@proxy.example&q=keep",
        "https://outer.example/?https_proxy=******@proxy.example&q=keep")
    @InlineData("https://outer.example/?Https_Proxy=http://u:p@ss-canary@proxy.example&q=keep",
        "https://outer.example/?Https_Proxy=http://******@proxy.example&q=keep")
    public func QueryProxyAssignmentsKeepLaterParametersWithoutAnAt(input string, expected string) {
        let output = filter.RedactLogText(input)
        Assert.DoesNotContain("canary", output)
        Assert.Equal(expected, output)
    }

    // Any '@' after the '&' could end userinfo, so the whole value stays masked.
    @Theory
    @InlineData("https_proxy=http://proxy.example&q=keep@example.org",
        "https_proxy=http://******@example.org", "proxy.example")
    @InlineData("HTTPS_PROXY=http://amp&user,name:secret@proxy.example&q=keep@example.org",
        "HTTPS_PROXY=http://******@example.org", "secret")
    @InlineData("https://outer.example/?https_proxy=http://proxy.example&q=keep@example.org",
        "https://outer.example/?https_proxy=http://******@example.org", "proxy.example")
    @InlineData("https://outer.example/?https_proxy=http://[::1]:3128&q=keep@example.org",
        "https://outer.example/?https_proxy=http://******@example.org", "[::1]")
    @InlineData("https://outer.example/?https_proxy=http://user:secret@proxy.example&q=keep@example.org",
        "https://outer.example/?https_proxy=http://******@example.org", "secret")
    @InlineData("https://outer.example/?a=1&HTTP_PROXY=http://u:secret@proxy.example:3128&next=neighbor@keep.example&z=2",
        "https://outer.example/?a=1&HTTP_PROXY=http://******@keep.example&z=2", "secret")
    @InlineData("https://outer.example/?https_proxy=http://u%40corp:secret@proxy.example&q=keep@example.org",
        "https://outer.example/?https_proxy=http://******@example.org", "secret")
    @InlineData("https://outer.example/?https_proxy=http://u%40corp:secret%40proxy.example&q=keep@example.org",
        "https://outer.example/?https_proxy=http://******@example.org", "secret")
    @InlineData("https://outer.example/?https_proxy=http://u:secret@[::1]:3128&q=keep@example.org",
        "https://outer.example/?https_proxy=http://******@example.org", "secret")
    @InlineData("https://outer.example/?https_proxy=u:secret@proxy.example&q=keep@example.org",
        "https://outer.example/?https_proxy=******@example.org", "secret")
    @InlineData("https://outer.example/?Https_Proxy=http://u:secret@proxy.example&q=keep@example.org",
        "https://outer.example/?Https_Proxy=http://******@example.org", "secret")
    @InlineData("https://outer.example/?HTTPS_PROXY=http://u:secret@proxy.example&q=keep@example.org",
        "https://outer.example/?HTTPS_PROXY=http://******@example.org", "secret")
    @InlineData("https://outer.example/?https_proxy=http://u:p@ss&w=x@host",
        "https://outer.example/?https_proxy=http://******@host", "p@ss&w=x")
    @InlineData("https://outer.example/?https_proxy=u:p@ss&w=x@host",
        "https://outer.example/?https_proxy=******@host", "p@ss&w=x")
    @InlineData("https://outer.example/?https_proxy=http://u:p@ss-secret@proxy.example&q=keep@example.org",
        "https://outer.example/?https_proxy=http://******@example.org", "secret")
    @InlineData("https://outer.example/?https_proxy=http://u:p@ss.example&w=secret@host.example",
        "https://outer.example/?https_proxy=http://******@host.example", "secret")
    @InlineData("https://outer.example/?https_proxy=http://u:p@ss:8080&w=secret@host",
        "https://outer.example/?https_proxy=http://******@host", "secret")
    @InlineData("https://outer.example/?https_proxy=http://u:p@ss@proxy.example&w=secret@host",
        "https://outer.example/?https_proxy=http://******@host", "secret")
    @InlineData("https://outer.example/?https_proxy=http://u:p@[::1]&w=secret@host",
        "https://outer.example/?https_proxy=http://******@host", "secret")
    @InlineData("https://outer.example/?https_proxy=http://u:p@ss.example/path&w=secret@host",
        "https://outer.example/?https_proxy=http://******@host", "secret")
    @InlineData("https://outer.example/?https_proxy=u:secret&q=x@proxy.example",
        "https://outer.example/?https_proxy=******@proxy.example", "secret")
    @InlineData("https://outer.example/?https_proxy=http://u:p&ss-secret@proxy.example",
        "https://outer.example/?https_proxy=http://******@proxy.example", "secret")
    @InlineData("https://outer.example/?https_proxy=http://u:p&w=secret@proxy.example",
        "https://outer.example/?https_proxy=http://******@proxy.example", "secret")
    @InlineData("https://outer.example/?https_proxy=http://dom&ain=x:S3cret@proxy.example",
        "https://outer.example/?https_proxy=http://******@proxy.example", "S3cret")
    @InlineData("https://outer.example/?https_proxy=http://alice:&k=Zq9secret@proxy.example",
        "https://outer.example/?https_proxy=http://******@proxy.example", "secret")
    @InlineData("https://outer.example/?https_proxy=http://alice:42&k=secret@proxy.example",
        "https://outer.example/?https_proxy=http://******@proxy.example", "secret")
    @InlineData("https://outer.example/?HTTPS_PROXY=http://u&a=b&c=d:secret@proxy.example",
        "https://outer.example/?HTTPS_PROXY=http://******@proxy.example", "secret")
    @InlineData("https://outer.example/?ALL_PROXY=socks5://u&w=x:secret@proxy.example&q=1",
        "https://outer.example/?ALL_PROXY=socks5://******@proxy.example&q=1", "secret")
    @InlineData("https://outer.example/?https_proxy=u&w=x:secret@proxy.example",
        "https://outer.example/?https_proxy=******@proxy.example", "secret")
    @InlineData("https://outer.example/?https_proxy=http://u&w=x:secret@proxy.example/path",
        "https://outer.example/?https_proxy=http://******@proxy.example/path", "secret")
    @InlineData("https://outer.example/?https_proxy=http://u&w=x:secret@[::1]",
        "https://outer.example/?https_proxy=http://******@[::1]", "secret")
    @InlineData("https://outer.example/?https_proxy=http://u&w=x:secret@proxy.example,more",
        "https://outer.example/?https_proxy=http://******@proxy.example,more", "secret")
    @InlineData("https://outer.example/?https_proxy=http://u&w=x:secret@proxy.example;q",
        "https://outer.example/?https_proxy=http://******@proxy.example;q", "secret")
    @InlineData("https://outer.example/?https_proxy=http://u&w=x:secret@proxy.example&q=keep@example.org",
        "https://outer.example/?https_proxy=http://******@example.org", "secret")
    @InlineData("https://outer.example/?https_proxy=http://u&w=x%3Asecret@proxy.example",
        "https://outer.example/?https_proxy=http://******@proxy.example", "secret")
    @InlineData("https://outer.example/?https_proxy=http://u&w=:secret@proxy.example",
        "https://outer.example/?https_proxy=http://******@proxy.example", "secret")
    @InlineData("https://outer.example/?https_proxy=http://proxy.example:&w=x:secret@p.example",
        "https://outer.example/?https_proxy=http://******@p.example", "secret")
    @InlineData("https://outer.example/?https_proxy=http://user.name&pw=secret@proxy.example",
        "https://outer.example/?https_proxy=http://******@proxy.example", "secret")
    @InlineData("https://outer.example/?https_proxy=http://user&w=x@host",
        "https://outer.example/?https_proxy=http://******@host", "user")
    @InlineData("https://outer.example/?http_proxy=http://proxy.example&https_proxy=http://u:secret@proxy.example&q=keep@example.org",
        "https://outer.example/?http_proxy=http://******@example.org", "secret")
    @InlineData("https://outer.example/?a=1&https_proxy=http://proxy.example&http_proxy=http://u&w=x:secret@p.example",
        "https://outer.example/?a=1&https_proxy=http://******@p.example", "secret")
    @InlineData("https://outer.example/?https_proxy=http://a:secret@p1.example&http_proxy=http://c:secret@p2.example&q=keep@example.org",
        "https://outer.example/?https_proxy=http://******@example.org", "secret")
    @InlineData("'https://outer.example/?https_proxy=http://u&w=x:secret@proxy.example'",
        "'https://outer.example/?https_proxy=http://******@proxy.example'", "secret")
    @InlineData("GET /?https_proxy=http://u&w=x:secret@proxy.example HTTP/1.1",
        "GET ******@proxy.example HTTP/1.1", "secret")
    @InlineData("GET https://outer.example/?https_proxy=http://u&w=x:secret@proxy.example HTTP/1.1",
        "GET https://outer.example/?https_proxy=http://******@proxy.example HTTP/1.1", "secret")
    public func QueryProxyAssignmentsMaskThroughTheLastAt(input string, expected string, secret string) {
        let output = filter.RedactLogText(input)
        Assert.DoesNotContain(secret, output)
        Assert.Equal(expected, output)
    }

    @Fact
    public func RegisteredDocumentsAreNotMistakenForUnrelatedJsonLeaves() {
        let credential = "{\"field\":\"opaque-credential\"}"
        using let lease = filter.Register(credential)
        Assert.Equal("******", Extract(filter.RedactJson(Wrap(credential))))
        let embedded = "{\"other\":\"unchanged\",\"nested\":$credential}"
        Assert.Equal("******", Extract(filter.RedactJson(Wrap(embedded))))
        Assert.Equal("opaque-credential", Extract(filter.RedactJson(Wrap("opaque-credential"))))
    }

    @Fact
    public func AlternateUnicodeEscapesAreDecodedBeforeMatching() {
        using let lease = filter.Register("a\"\\\nsecret")
        let encoded = "{\"text\":\"prefix \\u0061\\u0022\\u005c\\u000asecret suffix\"}"
        Assert.Equal("prefix ****** suffix", Extract(filter.RedactJson(encoded)))
        Assert.Equal("prefix ****** suffix", Extract(Extract(filter.RedactJson(Wrap(encoded)))))
    }

    @Fact
    public func DecodedClientMatchCanBeRewrittenButRawEscapeOverlapCannot() {
        Assert.True(filter.AddClientValues([]string{"\nsecret"}))
        let nested = "{\"text\":\"prefix \\u000asecret suffix\",\"other\":\"keep\"}"
        Assert.Equal("{\"text\":\"prefix ****** suffix\",\"other\":\"keep\"}", Extract(filter.RedactJson(Wrap(nested))))
        Assert.True(filter.AddClientValues([]string{"nsecret"}))
        Assert.Equal("******", Extract(filter.RedactJson(Wrap("{\"text\":\"\\nsecret\"}"))))
    }

    @Fact
    public func EmbeddedJsonRewritesSecondRoundMatchesPerStringValue() {
        Assert.True(filter.AddClientValues([]string{"private\n"}))
        let nested = "{\"text\":" + Quote("prefix priv\\u0061te\\\\n suffix") + ",\"other\":\"keep\"}"
        Assert.Equal("{\"text\":\"prefix ****** suffix\",\"other\":\"keep\"}", Extract(filter.RedactJson(Wrap(nested))))
    }

    @Fact
    public func SecondRoundMatchCrossingJsonDelimitersMasksTheOwningString() {
        using let document = filter.Register("{\"a\":\"s\",\"b\":\"drop\"}")
        using let leaf = filter.Register("drop")
        let embedded = "{\"a\":\"\\\\u0073\",\"b\":\"drop\"}"
        Assert.Equal("******", Extract(filter.RedactJson(Wrap(embedded))))
    }

    @Fact
    public func SerializedEscapeLiteralCannotBeIgnoredByDecodedLeaves() {
        using let lease = filter.Register("\\u0041")
        let embedded = "{\"text\":\"\\u0041\"}"
        using let result = JsonDocument.Parse(filter.RedactJson("[${Quote(embedded)},\"unchanged\"]"))
        Assert.Equal("******", result.RootElement[0].GetString())
        Assert.Equal("unchanged", result.RootElement[1].GetString())
        Assert.Equal("******", Extract(filter.RedactJson(embedded)))
    }

    @Fact
    public func DecodedRewriteCannotHideAnOriginalSerializationMatch() {
        using let serialized = filter.Register("\\u0041visible")
        using let other = filter.Register("drop")
        let json = "{\"text\":\"prefix \\u0041visible drop suffix\"}"
        Assert.Equal("******", Extract(filter.RedactJson(json)))
    }

    @Fact
    public func PrettyPrintedEmbeddedJsonKeepsUnrelatedFields() {
        using let lease = filter.Register("sensitive")
        let embedded = "{\n  \"token\": \"sensitive\",\n  \"other\": \"keep\"\n}"
        Assert.Equal("{\"token\":\"******\",\"other\":\"keep\"}", Extract(filter.RedactJson(Wrap(embedded))))
    }

    @Fact
    public func PrettyPrintedEmbeddedJsonRewritesEscapedSplitAndDuplicateLeaves() {
        using let lease = filter.Register("sensitive")
        let embedded = "{\n  \"note\": \"line\\nbreak \\\"quoted\\\" \\u00e9\",\n" +
            "  \"token\": \"sen\\u0073itive\",\n  \"token\": \"keep\",\n  \"token\": \"sensitive\"\n}"
        Assert.Equal("note=line\nbreak \"quoted\" \u00e9;token=******;token=keep;token=******;",
            Fields(Extract(filter.RedactJson(Wrap(embedded)))))
        let inner = "{\n    \"token\": \"sensitive\",\n    \"keep\": \"yes\"\n}"
        let nested = "{\n  \"payload\": ${Quote(inner)},\n  \"other\": \"keep\"\n}"
        using let result = JsonDocument.Parse(Extract(filter.RedactJson(Wrap(nested))))
        Assert.Equal("keep", result.RootElement.GetProperty("other").GetString())
        Assert.Equal("token=******;keep=yes;", Fields(result.RootElement.GetProperty("payload").GetString()!!))
    }

    @Fact
    public func PrettyPrintedEmbeddedJsonStillMasksUnaccountedMatches() {
        using let shortEscape = filter.Register("nsecret")
        using let serialized = filter.Register("\\u0041visible")
        using let other = filter.Register("drop")
        // The match runs through the short escape before "secret".
        let split = "{\n  \"v\": \"a\\nsecret\",\n  \"other\": \"drop\",\n  \"keep\": \"keep\"\n}"
        // The match is visible only in the original serialization.
        let value = "{\n  \"v\": \"\\u0041visible\",\n  \"other\": \"drop\",\n  \"keep\": \"keep\"\n}"
        // Property names are not rewritten, so the match cannot be accounted for.
        let name = "{\n  \"\\u0041visible\": \"drop\",\n  \"keep\": \"keep\"\n}"
        let duplicate = "{\n  \"v\": \"drop\",\n  \"v\": \"\\u0041visible\",\n  \"v\": \"keep\"\n}"
        let nested = "{\n  \"payload\": ${Quote(value)},\n  \"keep\": \"keep\"\n}"
        for embedded in []string{split, value, name, duplicate, nested} {
            using let result = JsonDocument.Parse(filter.RedactJson("[${Quote(embedded)},\"unchanged\"]"))
            Assert.Equal("******", result.RootElement[0].GetString())
            Assert.Equal("unchanged", result.RootElement[1].GetString())
        }
    }

    @Fact
    public func RawMatchesTouchingShortOrUnicodeEscapesMaskTheOwningString() {
        using let shortEscape = filter.Register("nsecret")
        using let unicodeEscape = filter.Register("fsecret")
        using let other = filter.Register("drop")
        Assert.Equal("******", Extract(filter.RedactJson(Wrap("{\"v\":\"\\nsecret\"}"))))
        // Rewriting the other leaf also normalizes the lowercase Unicode
        // escape away. It must not turn a syntax-spanning match into a rewrite.
        Assert.Equal("******", Extract(filter.RedactJson(Wrap("{\"v\":\"\\u002fsecret\",\"other\":\"drop\"}"))))
    }

    @Fact
    public func EmbeddedJsonParserDepthLimitMasksOnlyTheOwningString() {
        using let lease = filter.Register("sensitive")
        let leaf = "\"\\u0073ensitive\""
        let allowed = String('[', 64) + leaf + String(']', 64)
        Assert.Equal(String('[', 64) + "\"******\"" + String(']', 64), Extract(filter.RedactJson(Wrap(allowed))))
        let tooDeep = "[$allowed]"
        using let result = JsonDocument.Parse(filter.RedactJson("[${Quote(tooDeep)},\"unchanged\"]"))
        Assert.Equal("******", result.RootElement[0].GetString())
        Assert.Equal("unchanged", result.RootElement[1].GetString())
    }

    @Fact
    public func UntrustedPayloadMetadataAndLookalikePathsCannotGrantExemptions() {
        using let lease = filter.Register("secret")
        let spoof = "[{\"encoding\":\"base64\",\"content\":\"secret\"}," +
            "{\"mimeType\":\"text/plain\",\"data\":\"secret\"}," +
            "{\"type\":\"image\",\"data\":\"secret\",\"base64\":\"secret\"}," +
            "{\"type\":\"session.binary_asset\",\"data\":{\"data\":\"secret\"}}]"
        Assert.Equal(spoof.Replace("secret", "******"), filter.RedactJson(spoof))
        let nested = "{\"data\":\"secret\"}"
        let input = "{\"data\":\"secret\",\"other\":$nested,\"text\":${Quote(nested)},\"a/b~c\":\"secret\"}"
        using let doc = JsonDocument.Parse(filter.RedactJson(input, []string{"/data", "/a~1b~0c"}))
        Assert.Equal("secret", doc.RootElement.GetProperty("data").GetString())
        Assert.Equal("secret", doc.RootElement.GetProperty("a/b~c").GetString())
        Assert.Equal("******", doc.RootElement.GetProperty("other").GetProperty("data").GetString())
        Assert.Equal("{\"data\":\"******\"}", doc.RootElement.GetProperty("text").GetString())
    }

    @Fact
    public func EightEncodedDocumentsAreWalkedButNineMaskTheOuterString() {
        using let lease = filter.Register("sensitive")
        var nested = "prefix sensitive suffix"
        for i in 0 ... 8 {
            nested = Wrap(nested)
        }
        var safe = filter.RedactJson(Wrap(nested))
        for i in 0 ... 9 {
            safe = Extract(safe)
        }
        Assert.Equal("prefix ****** suffix", safe)
        Assert.Equal("******", Extract(filter.RedactJson(Wrap(Wrap(nested)))))
    }

    @Fact
    public func MatchBudgetIsSharedByNestedValuesButNotSiblingStrings() {
        using let lease = filter.Register("replace")
        let hits = StringBuilder("prefix ")
        for i in 0 ... 4096 {
            let _ = hits.Append("replace ")
        }
        let value = hits.ToString()
        Assert.Equal(value.Replace("replace", "******"), filter.Redact(value))
        Assert.Equal(value.Replace("replace", "******"), Extract(filter.RedactJson(Wrap(value))))
        let tooMany = value + "replace suffix"
        Assert.Equal("******", filter.Redact(tooMany))
        Assert.Equal("******", Extract(filter.RedactJson(Wrap(tooMany))))
        Assert.Equal("******", Extract(filter.RedactJson(Wrap("[${Quote(value)},\"replace\"]"))))
        using let result = JsonDocument.Parse(filter.RedactJson("[${Quote(tooMany)},\"replace suffix\"]"))
        Assert.Equal("******", result.RootElement[0].GetString())
        Assert.Equal("****** suffix", result.RootElement[1].GetString())
    }

    @Fact
    public func OnlyBinaryPayloadsAreBypassedAndKeysAndNumbersSurvive() {
        using let lease = filter.Register("secret")
        let input = "[{\"type\":\"session.binary_asset\",\"data\":{\"data\":\"c2VjcmV0\",\"description\":\"secret\"}}," +
            "{\"galaxyArchive\":\"file\",\"encoding\":\"base64\",\"content\":\"c2VjcmV0\"}," +
            "{\"galaxyArchive\":\"file\",\"encoding\":\"utf8\",\"content\":\"c2VjcmV0\"}," +
            "{\"type\":\"image\",\"data\":\"c2VjcmV0\"},{\"mimeType\":\"image/png\",\"data\":\"c2VjcmV0\"}," +
            "{\"data\":\"c2VjcmV0\",\"bytes\":\"c2VjcmV0\",\"secret\":\"secret\",\"large\":18446744073709551615}]"
        let paths = []string{"/0/data/data", "/1/content", "/3/data", "/4/data", "/5/bytes"}
        using let doc = JsonDocument.Parse(filter.RedactJson(input, paths))
        let items = doc.RootElement
        Assert.Equal("c2VjcmV0", items[0].GetProperty("data").GetProperty("data").GetString())
        Assert.Equal("******", items[0].GetProperty("data").GetProperty("description").GetString())
        Assert.Equal("c2VjcmV0", items[1].GetProperty("content").GetString())
        Assert.Equal("******", items[2].GetProperty("content").GetString())
        Assert.Equal("c2VjcmV0", items[3].GetProperty("data").GetString())
        Assert.Equal("c2VjcmV0", items[4].GetProperty("data").GetString())
        Assert.Equal("******", items[5].GetProperty("data").GetString())
        Assert.Equal("c2VjcmV0", items[5].GetProperty("bytes").GetString())
        Assert.Equal("******", items[5].GetProperty("secret").GetString())
        Assert.Equal(uint64.MaxValue, items[5].GetProperty("large").GetUInt64())
    }
}
