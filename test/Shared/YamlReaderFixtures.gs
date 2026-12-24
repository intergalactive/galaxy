package Galaxy.Testing.Yaml

import Galaxy.Base.Yaml
import System
import System.Collections.Generic
import System.Globalization
import System.Text

internal data class YamlFixture(Name string, Input []byte, Limit int32, Profile YamlConstructs, Expected string)

internal shared class YamlReaderFixtures {
    internal func All() []YamlFixture {
        return []YamlFixture{
            Case("block", "root:\n  - name: 'it''s'\n    text: |-\n      first\n      second\n  - null\n",
                "M@1:1{Plain:String@1:1=root:S@2:3[M@2:5{Plain:String@2:5=name:SingleQuoted:String@2:11=it's,Plain:String@3:5=text:Literal:String@3:11=first\\nsecond},Plain:Null@6:5=null]}"),
            Case("flow", "row: [12, -0xFF, true,\n  {\"key\": [false, ~, \"true\", '0'], alt: no}]\n",
                "M@1:1{Plain:String@1:1=row:S@1:6[Plain:Integer@1:7=12,Plain:String@1:11=-0xFF,Plain:Boolean@1:18=true,M@2:3{DoubleQuoted:String@2:4=key:S@2:11[Plain:Boolean@2:12=false,Plain:Null@2:19=~,DoubleQuoted:String@2:22=true,SingleQuoted:String@2:30=0],Plain:String@2:36=alt:Plain:String@2:41=no}]}"),
            Case("block-and-tags-as-data", "line: \"a\\nb\"\r\nliteral: |\r\n  # & * !\r\n",
                "M@1:1{Plain:String@1:1=line:DoubleQuoted:String@1:7=a\\nb,Plain:String@2:1=literal:Literal:String@2:10=# & * !\\n}"),
            Case("indentless-sequence", "---\nlist:\n- 0xFF\n- 0o12\n- -5\n- # null\n...\n",
                "M@2:1{Plain:String@2:1=list:S@3:1[Plain:Integer@3:3=0xFF,Plain:Integer@4:3=0o12,Plain:Integer@5:3=-5,Plain:Null@6:3=]}"),
            Case("anchor-key", "parent:\n  &hold name: child\n", "AnchorNotAllowed@2:3"),
            Case("alias-flow", "row: [12,\n  *hold]\n", "AliasNotAllowed@2:3"),
            Case("tag-value", "key:\n  !secret value\n", "TagNotAllowed@2:3"),
            Case("not-folded", "key: >\n  a\n  b\n", "UnsupportedConstruct@1:6"),
            Case("recording-decimal", "costUsd: 0.00042\nretryAfter: 1e-3\n",
                "M@1:1{Plain:String@1:1=costUsd:Plain:Float@1:10=0.00042,Plain:String@2:1=retryAfter:Plain:Float@2:13=1e-3}"),
            Case("recording-quoted-decimal", "retryAfter: \"0.5\"\n",
                "M@1:1{Plain:String@1:1=retryAfter:DoubleQuoted:String@1:13=0.5}"),
            Case("not-nonfinite", "key: -.inf\n", "UnsupportedConstruct@1:6"),
            Case("not-decimal-overflow", "key: 1e999\n", "UnsupportedConstruct@1:6"),
            Case("mixed-case-specials", "[.iNf, .nAn]", "S@1:1[Plain:String@1:2=.iNf,Plain:String@1:8=.nAn]"),
            Case("consumer-denies-float", "key: 0.00042\n", "UnsupportedConstruct@1:6", YamlConstructs.Mappings | YamlConstructs.Strings),
            Case("consumer-profile", "key: >-\n  a\n  b\n",
                "M@1:1{Plain:String@1:1=key:Folded:String@1:6=a b}", YamlConstructs.Recordings | YamlConstructs.FoldedStrings),
            Case("consumer-denies-sequence", "key: []\n", "UnsupportedConstruct@1:6", YamlConstructs.Mappings | YamlConstructs.Strings),
            Case("exact-utf8-limit", "'é'", "SingleQuoted:String@1:1=é", limit: 4),
            Case("too-large-and-malformed", "[é", "ByteLimit@1:1", limit: 2),
            YamlFixture("invalid-encoding", []byte{255}, 1, YamlConstructs.Recordings, "Encoding@1:1"),
            YamlFixture("too-large-before-decoding", []byte{255}, 0, YamlConstructs.Recordings, "ByteLimit@1:1"),
            Case("tab-indentation", "key:\n \tvalue", "Syntax@2:2"),
            Case("empty-flow-item", "key: [0,,]\n", "Syntax@1:9"),
            Case("empty-flow-entry", "key: {,}\n", "Syntax@1:7"),
            Case("block-value-separator", "key: a: b\n", "Syntax@1:7"),
            Case("flow-value-separator", "{key: a: b}\n", "Syntax@1:8"),
            Case("flow-colon-before-nbsp", "{message: Note:\u00A0done}\n",
                "M@1:1{Plain:String@1:2=message:Plain:String@1:11=Note:\u00A0done}"),
            Case("plain-urls", "block: https://example.com\nflow: {url: https://example.com}\n",
                "M@1:1{Plain:String@1:1=block:Plain:String@1:8=https://example.com,Plain:String@2:1=flow:M@2:7{Plain:String@2:8=url:Plain:String@2:13=https://example.com}}"),
            Case("root-literal-comment", "|\n# trailing comment\n", "Literal:String@1:1="),
            Case("root-literal-indented-hash", "|\n  # scalar content\n", "Literal:String@1:1=# scalar content\\n"),
            Case("escaped-control-and-astral-text", "\"\\x01🐈\"", "DoubleQuoted:String@1:1=\u0001🐈"),
            Case("nonprintable-in-comment", "# ok\r\n# 🐈\u007F", "Syntax@2:5"),
            Case("nonprintable-bmp-noncharacter", "'\uFFFF'", "Syntax@1:2"),
            Case("bad-escape", "name: \"bad\\q\"\n", "Syntax@1:11"),
            Case("bad-escape-after-crlf-continuation", "name: \"start\\\r\n  🐈\\q\"\r\n", "Syntax@2:5"),
            Case("bad-flow-key-escape", "map: {\"bad\\q\": value}\n", "Syntax@1:11")
        }
    }

    private func Case(name string, input string, expected string, profile YamlConstructs = YamlConstructs.Recordings,
        limit int32 = 4096) YamlFixture {
        return YamlFixture(name, Encoding.UTF8.GetBytes(input), limit, profile, expected)
    }

    internal func Evaluate(fixture YamlFixture) string {
        try {
            return Render(YamlNodeReader.Parse(fixture.Input, fixture.Limit, fixture.Profile))
        } catch (ex YamlParseException) {
            return "${ex.Kind}@${Position(ex.Line, ex.Column)}"
        }
    }

    private func Render(node YamlNode) string {
        let position = Position(node.Line, node.Column)
        if let mapping = node.Mapping {
            let entries = List[string]()
            for entry in mapping {
                let keyPosition = Position(entry.KeyLine, entry.KeyColumn)
                entries.Add("${entry.KeyScalarStyle}:${entry.KeyScalarKind}@$keyPosition=${Escape(entry.Key)}:${Render(entry.Value)}")
            }
            return "M@$position{${string.Join(",", entries)}}"
        }
        if let elements = node.Sequence {
            let items = List[string]()
            for item in elements {
                items.Add(Render(item))
            }
            return "S@$position[${string.Join(",", items)}]"
        }
        return "${node.ScalarStyle}:${node.ScalarKind}@$position=${Escape(node.Value ?? "")}"
    }

    private func Escape(text string) string -> text.Replace("\\", "\\\\").Replace("\n", "\\n")

    private func Position(line int32, column int32) string ->
        line.ToString(CultureInfo.InvariantCulture) + ":" + column.ToString(CultureInfo.InvariantCulture)
}
