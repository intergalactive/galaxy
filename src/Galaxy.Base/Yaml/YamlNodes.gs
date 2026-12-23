package Galaxy.Base.Yaml

import System
import System.Collections.Generic
import System.Globalization

@Flags
public enum YamlConstructs {
    None = 0,
    Mappings = 1,
    Sequences = 2,
    Strings = 4,
    Integers = 8,
    Booleans = 16,
    Nulls = 32,
    LiteralStrings = 64,
    FoldedStrings = 128,
    Anchors = 256,
    Aliases = 512,
    Tags = 1024,
    FloatingPoint = 2048,
    Recordings = Mappings | Sequences | Strings | Integers | Booleans | Nulls | LiteralStrings
}

public enum YamlErrorKind {
    Syntax, ByteLimit, Encoding, ResourceLimit, UnsupportedConstruct,
    AnchorNotAllowed, AliasNotAllowed, TagNotAllowed
}

// Coordinates are one-based; columns count UTF-16 code units.
public sealed class YamlParseException : Exception {
    public let Kind YamlErrorKind
    public let Line int32
    public let Column int32
    internal let Detail string

    internal init(message string, line int32, column int32 = 1, kind YamlErrorKind = YamlErrorKind.Syntax)
        : base("YAML parse error at line $line, column $column: $message") {
        Detail = message
        Line = line
        Column = column
        Kind = kind
    }
}

public enum YamlNodeKind { Scalar, Mapping, Sequence, Alias }
public enum YamlScalarStyle { Plain, SingleQuoted, DoubleQuoted, Literal, Folded }
public enum YamlScalarKind { String, Integer, Boolean, Null, Float }

public sealed class YamlNode {
    public let Line int32
    public let Column int32
    public prop NodeKind YamlNodeKind -> switch Kind {
        case "mapping": YamlNodeKind.Mapping
        case "sequence": YamlNodeKind.Sequence
        case "alias": YamlNodeKind.Alias
        default: YamlNodeKind.Scalar
    }
    public prop ScalarStyle YamlScalarStyle? -> if let style = Style { YamlScalars.GetStyle(style) } else { nil }
    public prop ScalarKind YamlScalarKind? -> if let value = Value { YamlScalars.Resolve(value, Style, Tag, IsNull) } else { nil }
    public prop Value string? { get; internal set; }
    public prop Anchor string? { get; internal set; }
    public prop Tag string? { get; internal set; }
    public prop AliasName string? { get; internal set; }
    public prop Mapping IReadOnlyList[YamlMappingEntry]? -> Entries
    public prop Sequence IReadOnlyList[YamlNode]? -> Items

    internal var Kind string = "scalar"
    internal var Style string? = nil
    internal var IsNull bool = false
    internal var Entries List[YamlMappingEntry]? = nil
    internal var Items List[YamlNode]? = nil

    internal init(line int32, column int32) {
        Line = line
        Column = column
    }
}

public sealed class YamlMappingEntry {
    public let Key string
    public let KeyLine int32
    public let KeyColumn int32
    public prop KeyScalarStyle YamlScalarStyle -> YamlScalars.GetStyle(KeyStyle)
    public prop KeyScalarKind YamlScalarKind -> YamlScalars.Resolve(Key, KeyStyle, KeyTag, false)
    public prop KeyAnchor string? { get; internal set; }
    public prop KeyTag string? { get; internal set; }
    public prop Value YamlNode { get; internal set; }
    internal var KeyStyle string = "plain"

    internal init(key string, keyLine int32, keyColumn int32, value YamlNode) {
        Key = key
        KeyLine = keyLine
        KeyColumn = keyColumn
        Value = value
    }
}

internal data class YamlFeatureOccurrence(Kind string, Name string, Line int32)

internal sealed class YamlReplyLimitException : Exception {}

internal data class YamlParseResult(
    Root YamlNode,
    Anchors List[YamlFeatureOccurrence],
    Aliases List[YamlFeatureOccurrence],
    Tags List[YamlFeatureOccurrence]
)

internal shared class YamlScalars {
    internal func GetStyle(style string) YamlScalarStyle -> switch style {
        case "singleQuoted": YamlScalarStyle.SingleQuoted
        case "doubleQuoted": YamlScalarStyle.DoubleQuoted
        case "literal": YamlScalarStyle.Literal
        case "folded": YamlScalarStyle.Folded
        default: YamlScalarStyle.Plain
    }

    internal func Resolve(text string, style string?, tag string?, isNull bool) YamlScalarKind {
        if style != "plain" || tag != nil {
            return YamlScalarKind.String
        }
        if isNull || text == "" || text == "~" || text == "null" || text == "Null" || text == "NULL" {
            return YamlScalarKind.Null
        }
        if text == "true" || text == "True" || text == "TRUE" || text == "false" || text == "False" || text == "FALSE" {
            return YamlScalarKind.Boolean
        }

        var index = if text[0] == '+' || text[0] == '-' { 1 } else { 0 }
        var radix = 10
        if index == 0 && text.Length > 2 && text[0] == '0' && (text[1] == 'x' || text[1] == 'o') {
            radix = if text[1] == 'x' { 16 } else { 8 }
            index = 2
        }
        let start = index
        while index < text.Length {
            let ch = text[index]
            let digit = if ch >= '0' && ch <= '9' { ch - '0' } else if ch >= 'a' && ch <= 'f' { ch - 'a' + 10 } else if ch >= 'A' && ch <= 'F' { ch - 'A' + 10 } else { 16 }
            if digit >= radix {
                break
            }
            index += 1
        }
        if index > start && index == text.Length {
            return YamlScalarKind.Integer
        }
        if radix == 10 && double.TryParse(text, NumberStyles.AllowLeadingSign | NumberStyles.AllowDecimalPoint |
            NumberStyles.AllowExponent, CultureInfo.InvariantCulture, out let _) {
            // .NET also recognizes NaN and Infinity; YAML uses the dotted spellings.
            if text.IndexOf('.') >= 0 || text.IndexOf('e') >= 0 || text.IndexOf('E') >= 0 {
                return YamlScalarKind.Float
            }
        }
        let unsigned = if text[0] == '+' || text[0] == '-' { text.AsSpan(1) } else { text.AsSpan() }
        if unsigned.Equals(".inf".AsSpan(), StringComparison.OrdinalIgnoreCase) ||
           text.Equals(".nan", StringComparison.OrdinalIgnoreCase) {
            return YamlScalarKind.Float
        }
        return YamlScalarKind.String
    }
}
