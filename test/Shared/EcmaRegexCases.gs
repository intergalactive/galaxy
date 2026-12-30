package Galaxy.Testing.Patterns

import Galaxy.Base.Patterns
import System
import System.Threading.Tasks

internal sealed class EcmaRegexCase(name string, pattern string, input string, expected string,
                                    flags string = "", caseSensitive bool = true) {
    internal prop Name string -> name
    internal prop Expected string -> expected

    // Callers pass a budget for a deterministic outcome; it must not race a busy thread pool.
    internal async func RunAsync(budget TimeSpan) Task[string] {
        if !EcmaRegex.TryCompile(pattern, flags, caseSensitive, out let compiled, out let error, out _) || compiled == nil {
            return error.ToString()
        }
        let outcome = await compiled.MatchAsync(input, budget)
        return outcome.ToString()
    }
}

internal class EcmaRegexCases {
    shared {
        internal func All() []EcmaRegexCase -> []EcmaRegexCase{
            EcmaRegexCase("named capture and backreference", "^(?<x>a)\\k<x>$", "aa", "Match"),
            EcmaRegexCase("same name in disjoint nested alternatives", "^(?:(?<x>a)|(?:(?<x>b)))\\k<x>$", "bb", "Match"),
            EcmaRegexCase("backreference inside a later alternative", "^(?:(?<x>a)|(?<x>b)\\k<x>)$", "bb", "Match"),
            EcmaRegexCase("backreference cannot ignore a later capture", "^(?:(?<x>a)|(?<x>b)\\k<x>)$", "b", "NoMatch"),
            EcmaRegexCase("same name on one path across disjunctions", "(?:(?<x>a)|b)(?:c|(?<x>d))", "", "InvalidPattern"),
            EcmaRegexCase("same name globally and within an alternative", "(?<x>a)(?:b|(?<x>c))", "", "InvalidPattern"),
            EcmaRegexCase("escaped duplicate names compare after decoding", "(?<x>a)(?<\\u0078>b)", "", "InvalidPattern", "u"),
            EcmaRegexCase("capture in an unchosen branch", "^(a|(b))\\2$", "a", "Match"),
            EcmaRegexCase("Unicode code-point escape", "^\\u{1F600}$", "😀", "Match", "u"),
            EcmaRegexCase("legacy identity escape", "^\\u{2}$", "uu", "Match"),
            EcmaRegexCase("invalid Unicode code point", "\\u{110000}", "", "InvalidPattern", "u"),
            EcmaRegexCase("legacy code-unit dot", "^.$", "😀", "NoMatch"),
            EcmaRegexCase("Unicode code-point dot", "^.$", "😀", "Match", "u"),
            EcmaRegexCase("non-Unicode astral literal quantifier", "^😀+$", "😀😀", "NoMatch"),
            EcmaRegexCase("Unicode astral literal quantifier", "^😀+$", "😀😀", "Match", "u"),
            EcmaRegexCase("lone UTF-16 surrogate", "^" + char(0xd800).ToString() + "$",
                          char(0xd800).ToString(), "Match", "u"),
            EcmaRegexCase("literal NUL in pattern and input", "^a\0b$", "a\0b", "Match"),
            EcmaRegexCase("variable-length lookbehind", "(?<=a+)b", "aab", "Match"),
            EcmaRegexCase("lookbehind matches backwards", "(?<=\\1(a))b", "aab", "Match"),
            EcmaRegexCase("empty character class", "[]", "a", "NoMatch", "u"),
            EcmaRegexCase("complement of empty character class", "[^]", "\n", "Match"),
            EcmaRegexCase("legacy class escape at range endpoint", "[\\d-a]", "-", "Match"),
            EcmaRegexCase("Unicode class escape at range endpoint", "[\\d-a]", "-", "InvalidPattern", "u"),
            EcmaRegexCase("legacy class subtraction syntax is literal", "[a-z-[aeiou]]", "b]", "Match"),
            EcmaRegexCase("Unicode-set intersection", "^[\\p{ASCII}&&\\p{Letter}]+$", "Ab", "Match", "v"),
            EcmaRegexCase("Unicode-set subtraction", "^[\\p{ASCII}--[A-Z]]$", "A", "NoMatch", "v"),
            EcmaRegexCase("Unicode-set literal punctuator must be escaped", "[()]", "(", "InvalidPattern", "v"),
            EcmaRegexCase("Unicode-set mode allows bare slash and hyphen outside classes", "^path/to-file$", "path/to-file", "Match", "v"),
            EcmaRegexCase("Unicode-set mode allows doubled punctuation outside classes", "^!!$", "!!", "Match", "v"),
            EcmaRegexCase("Unicode-set doubled punctuator must be escaped inside a class", "[!!]", "!", "InvalidPattern", "v"),
            EcmaRegexCase("empty binary property value", "\\p{ASCII=}", "a", "InvalidPattern", "u"),
            EcmaRegexCase("empty general category value", "\\p{Letter=}", "a", "InvalidPattern", "v"),
            EcmaRegexCase("empty script value", "\\p{Script=}", "a", "InvalidPattern", "u"),
            EcmaRegexCase("named property value", "^\\p{Script=Latin}$", "a", "Match", "v"),
            EcmaRegexCase("string class inside lookbehind", "(?<=[\\q{ab}])c", "abc", "Match", "v"),
            EcmaRegexCase("string class inside lookbehind keeps order", "(?<=[\\q{ab}])c", "bac", "NoMatch", "v"),
            EcmaRegexCase("string or character class inside lookbehind", "(?<=[\\q{ab}x])c", "abc", "Match", "v"),
            EcmaRegexCase("Unicode-set alternation bar must be escaped", "(?<=[\\q{ab}|x])c", "abc", "InvalidPattern", "v"),
            EcmaRegexCase("multi-string class inside lookbehind", "(?<=[\\q{ab|cd}])e", "cde", "Match", "v"),
            EcmaRegexCase("longest string first inside lookbehind", "(?<=^[\\q{abc|ab}])d", "abcd", "Match", "v"),
            EcmaRegexCase("quantified string class inside lookbehind", "(?<=^[\\q{ab}]+)c", "ababc", "Match", "v"),
            EcmaRegexCase("case-folded string class inside lookbehind", "(?<=[\\q{ab}])c", "ABc", "Match", "vi"),
            EcmaRegexCase("string property inside lookbehind", "(?<=\\p{RGI_Emoji_Flag_Sequence})x", "🇫🇷x", "Match", "v"),
            EcmaRegexCase("negated class whose subtraction may contain strings", "[^\\q{ab}--\\q{ab}]", "a", "InvalidPattern", "v"),
            EcmaRegexCase("negated class whose intersection may contain strings", "[^\\q{ab}&&\\q{ab}]", "a", "InvalidPattern", "v"),
            EcmaRegexCase("negated class with an empty string", "[^\\q{}]", "a", "InvalidPattern", "v"),
            EcmaRegexCase("negated class with single-character strings", "[^\\q{a|b}]", "c", "Match", "v"),
            EcmaRegexCase("negated intersection with characters", "[^[\\q{ab}]&&a]", "a", "Match", "v"),
            EcmaRegexCase("negated subtraction of strings from characters", "[^a--[\\q{ab}]]", "b", "Match", "v"),
            EcmaRegexCase("legacy identity escape of a letter", "\\q", "q", "Match"),
            EcmaRegexCase("Unicode identity escape of a letter", "\\q", "q", "InvalidPattern", "u"),
            EcmaRegexCase("reversed range", "[z-a]", "z", "InvalidPattern"),
            EcmaRegexCase("unterminated group", "(a", "a", "InvalidPattern"),
            EcmaRegexCase("illegal engine-specific atomic group", "(?>a)", "a", "InvalidPattern"),
            EcmaRegexCase("illegal engine-specific named group", "(?'x'a)", "a", "InvalidPattern"),
            EcmaRegexCase("absolute end does not skip final newline", "a$", "a\n", "NoMatch"),
            EcmaRegexCase("multiline uses all ECMAScript line terminators", "^b$", "a\rb\u2028c", "Match", "m"),
            EcmaRegexCase("dot excludes carriage return", ".", "\r", "NoMatch"),
            EcmaRegexCase("dotall includes carriage return", ".", "\r", "Match", "s"),
            EcmaRegexCase("whitespace includes byte order mark", "^\\s$", "\ufeff", "Match"),
            EcmaRegexCase("case sensitive by default", "a", "A", "NoMatch"),
            EcmaRegexCase("caller can disable case sensitivity", "a", "A", "Match", caseSensitive: false),
            EcmaRegexCase("explicit i enables Unicode simple fold", "[a-z]", "ſ", "Match", "iu"),
            EcmaRegexCase("non-Unicode fold does not promote to ASCII", "[a-z]", "ſ", "NoMatch", "i"),
            EcmaRegexCase("reversed flag order is accepted", ".", "\n", "Match", "sgd"),
            EcmaRegexCase("sticky tests the beginning", "a", "ba", "NoMatch", "y"),
            EcmaRegexCase("global first test searches", "a", "ba", "Match", "g"),
            EcmaRegexCase("duplicate flag", "a", "a", "InvalidFlags", "ii"),
            EcmaRegexCase("unknown flag", "a", "a", "InvalidFlags", "x"),
            EcmaRegexCase("uppercase flag", "a", "a", "InvalidFlags", "I"),
            EcmaRegexCase("mutually exclusive Unicode flags", "a", "a", "InvalidFlags", "vu")
        }
    }
}
