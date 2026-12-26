package Galaxy.Base.Strings

public shared class PromptWhitespace {
    private const Characters string = "\u0009\u000a\u000b\u000c\u000d\u0020\u00a0\u1680" +
        "\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a" +
        "\u2028\u2029\u202f\u205f\u3000\ufeff"

    public func Contains(value char) bool -> Characters.IndexOf(value) >= 0

    public func Trim(value string) string {
        var start = 0
        var end = value.Length
        while start < end && Contains(value[start]) { start++ }
        while end > start && Contains(value[end - 1]) { end-- }
        return value.Substring(start, end - start)
    }
}
