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
