package Galaxy.Conformance.Tests

import Galaxy.Conformance
import Galaxy.Conformance.Patterns
import System
import System.IO
import Xunit

public class PatternTests {
    @Theory
    @InlineData("{\"a\":{\"n\":1}}", "{\"a\":{\"n\":1,\"m\":2},\"b\":3}")
    @InlineData("{\"$$exact\":true,\"a\":\"$$any\"}", "{\"a\":null}")
    @InlineData("[1,\"$$any\",false,null]", "[1,{\"x\":1},false,null]")
    @InlineData("[\"$$capture:x\",\"$$ref:x\"]", "[{\"key\":[null]},{\"key\":[null]}]")
    @InlineData("[\"$$capture:x\",\"$$capture:x\"]", "[1.00,10e-1]")
    @InlineData("-0.000e-5000", "0")
    @InlineData("0.00000000000000000000000000000000000000001", "1e-41")
    @InlineData("100e9999999999999999999999", "1e10000000000000000000001")
    @InlineData("184467440737095516160000000000001", "184467440737095516160000000000001.00")
    public func Accepted(pattern string, actual string) {
        PatternMatcher().Match(SuiteJson.Parse(pattern), SuiteJson.Parse(actual))
    }

    @Theory
    @InlineData("{\"x\":null}", "{}", "#/x")
    @InlineData("{\"$$exact\":true}", "{\"x\":null}", "exact object")
    @InlineData("[1,2]", "[2,1]", "#/0")
    @InlineData("[1]", "[1,2]", "items")
    @InlineData("[null]", "[false]", "#/0")
    @InlineData("\"1\"", "1", "String")
    @InlineData("\"$$ref:absent\"", "null", "unbound")
    @InlineData("\"$$capture:\"", "null", "name")
    @InlineData("[\"$$capture:a\",\"$$capture:a\"]", "[1,2]", "$$capture:a")
    @InlineData("[\"$$capture:a\",\"$$ref:a\"]", "[{}, {\"extra\":1}]", "$$ref:a")
    @InlineData("[\"$$capture:a\",\"$$ref:a\"]", "[\"$$any\", \"text\"]", "$$ref:a")
    @InlineData("[\"$$capture:a\",\"$$ref:a\"]", "[null, 1]", "$$ref:a")
    @InlineData("9007199254740992", "9007199254740993", "numbers")
    @InlineData("1.0000000000000000000000000000001", "1", "numbers")
    @InlineData("-1e-10000", "1e-10000", "numbers")
    @InlineData("1e99999999999999999999", "1e99999999999999999998", "numbers")
    public func Rejected(pattern string, actual string, detail string) {
        let ex = Assert.Throws[InvalidDataException](() -> PatternMatcher().Match(SuiteJson.Parse(pattern), SuiteJson.Parse(actual)))
        Assert.Contains(detail, ex.Message, StringComparison.Ordinal)
    }

    @Fact
    public func FailedCandidateDoesNotBindAndReferencesMatchLiteralData() {
        let matcher = PatternMatcher()
        let _ = Assert.Throws[InvalidDataException](() ->
            matcher.Match(SuiteJson.Parse("[\"$$capture:key\",1]"), SuiteJson.Parse("[null,2]")))
        matcher.Match(SuiteJson.Parse("\"$$capture:key\""), SuiteJson.Parse("{\"$$exact\":true,\"value\":\"$$any\"}"))
        matcher.Match(SuiteJson.Parse("\"$$ref:key\""), SuiteJson.Parse("{\"value\":\"$$any\",\"$$exact\":true}"))
        Assert.Equal("$$any", SuiteJson.Text(matcher.Resolve("key"), "value"))
    }

    @Fact
    public func MaterializeSubstitutesRefsLiterallyAndPreservesLosslessNumbers() {
        let matcher = PatternMatcher()
        matcher.Match(
            SuiteJson.Parse("{\"id\":\"$$capture:big\",\"raw\":\"$$capture:lit\"}"),
            SuiteJson.Parse("{\"id\":9007199254740993,\"raw\":{\"a\":\"$$any\",\"b\":\"$$ref:other\"}}")
        )
        let materialized = matcher.Materialize(
            SuiteJson.Parse("{\"echoed\":\"$$ref:big\",\"nested\":[\"$$ref:lit\",true,null]}")
        )
        Assert.Equal("9007199254740993", materialized.GetProperty("echoed").GetRawText())
        Assert.Equal("$$any", SuiteJson.Text(materialized.GetProperty("nested")[0], "a"))
        Assert.Equal("$$ref:other", SuiteJson.Text(materialized.GetProperty("nested")[0], "b"))
    }

    @Theory
    @InlineData("\"$$ref:missing\"", "unbound capture")
    @InlineData("\"$$ref:\"", "missing reference name")
    @InlineData("\"$$any\"", "outbound value cannot contain")
    @InlineData("{\"x\":\"$$capture:a\"}", "outbound value cannot contain")
    public func MaterializeRejectsUnboundOrNonConcreteTokens(template string, diagnostic string) {
        let ex = Assert.Throws[InvalidDataException](() -> PatternMatcher().Materialize(SuiteJson.Parse(template)))
        Assert.Contains(diagnostic, ex.Message, StringComparison.Ordinal)
    }
}
