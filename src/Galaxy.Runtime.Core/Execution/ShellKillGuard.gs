package Galaxy.Runtime.Core

import Galaxy.Base.Processes
import System
import System.Collections.Generic
import System.Globalization
import System.Text

internal data class ShellKillToken(Text string, Literal bool = false, SingleQuoted bool = false) {
    internal prop Separator bool -> !Literal && Text is (";" or "|" or "|&" or "||" or "&" or "(" or ")" or "{" or "}" or "\r" or "\n")
}

internal data class ShellKillInput(Words List[ShellKillToken], Substitutions List[ShellKillInput], Uncertain bool,
                                  TooDeep bool)

internal shared class ShellKillGuard {
    private let MaxDepth int32 = 32
    private let ancestorGate object = Object()
    private var ancestors HashSet[int32]?

    internal func Allows(command string, kind ShellKind) bool -> AllowsText(command, kind, 0)

    private func AllowsText(command string, kind ShellKind, depth int32) bool {
        var offset = 0
        return AllowsInput(Tokenize(command, kind, ref offset, '\0', depth), kind, depth)
    }

    private func AllowsInput(input ShellKillInput, kind ShellKind, depth int32) bool {
        if input.TooDeep || depth >= MaxDepth { return false }
        for nested in input.Substitutions {
            if !AllowsInput(nested, kind, depth + 1) { return false }
        }
        let words = input.Words
        let count = words.Count
        if input.Uncertain && MentionsKill(words, 0, count, includeSingle: false) { return false }
        var start = 0
        var pipeline = 0
        var inherited int32? = nil
        let subshells = Stack[(int32, int32?)]()
        for end in 0 ... count {
            if words[end].Separator {
                let separator = words[end].Text
                if separator == "&" && end + 1 < count && words[end + 1].Separator && words[end + 1].Text == "{" &&
                   MentionsKill(words, 0, count, includeSingle: false) { return false }
                if !AllowsCommand(words, start, end, pipeline, kind, depth) { return false }
                if separator == "(" && kind == ShellKind.Bash {
                    // Shells inside a subshell still receive its pipeline input.
                    subshells.Push((pipeline, inherited))
                    if pipeline < start { inherited = pipeline }
                } else if separator == ")" && subshells.TryPop(out let enclosing) {
                    let (savedPipeline, savedInherited) = enclosing
                    pipeline = savedPipeline
                    inherited = savedInherited
                } else if separator is not ("|" or "|&") {
                    pipeline = inherited ?? (end + 1)
                }
                start = end + 1
            }
        }
        return AllowsCommand(words, start, count, pipeline, kind, depth)
    }

    private func AllowsCommand(words List[ShellKillToken], start int32, end int32, pipeline int32,
                               kind ShellKind, depth int32, fixedOperands bool = true) bool {
        if depth >= MaxDepth { return false }
        var index = start
        var literalOperands = fixedOperands
        while index < end {
            let word = words[index]
            if kind == ShellKind.Bash && !word.Literal && IsAssignment(word.Text) {
                index += 1
                continue
            }
            let name = Name(word.Text)
            if IsKillName(name) {
                if name is ("pkill" or "killall") || !literalOperands { return false }
                guard let protectedPids = ProtectedPids() else { return false }
                let form = if name == "spps" || (name == "kill" && kind == ShellKind.PowerShell) { "stop-process" } else { name }
                return AllowsPids(form, words, index + 1, end, protectedPids)
            }
            if name is ("bash" or "sh" or "dash" or "zsh" or "ksh" or "pwsh" or "powershell") {
                return AllowsShell(words, index + 1, end, pipeline, name, depth)
            }
            if name is ("if" or "then" or "elif" or "else" or "do" or "while" or "until" or "!" or "{") {
                index += 1
                continue
            }
            if name == "find" {
                for action in (index + 1) ... end {
                    if words[action].Text is ("-exec" or "-execdir" or "-ok" or "-okdir") {
                        var limit = action + 1
                        while limit < end && words[limit].Text is not (";" or "+") { limit += 1 }
                        if !AllowsCommand(words, action + 1, limit, pipeline, kind, depth + 1, fixedOperands: false) {
                            return false
                        }
                    }
                }
                return true
            }
            if name is ("eval" or "source" or "." or "iex" or "invoke-expression" or "foreach-object") {
                return !MentionsKill(words, 0, words.Count, includeSingle: false) &&
                       !MentionsKill(words, index + 1, end, includeSingle: true)
            }
            if name is ("doas" or "stdbuf" or "ionice" or "chrt" or "taskset" or "watch" or "parallel" or "flock" or "busybox") {
                // These wrappers have their own invocation grammar, so operands aren't provably literal.
                return !MentionsKill(words, index + 1, end, includeSingle: true)
            }
            if name is not ("sudo" or "env" or "nohup" or "exec" or "command" or "builtin" or
                "time" or "timeout" or "nice" or "setsid" or "xargs") {
                if name is ("for" or "case" or "select" or "function") ||
                   word.Text.IndexOfAny([]char{'$', '=', '<', '>'}) >= 0 {
                    return !MentionsKill(words, index, end, includeSingle: false)
                }
                return true
            }
            if name == "xargs" { literalOperands = false }
            index += 1
            while index < end {
                let option = words[index].Text
                if name == "command" && option is ("-v" or "-V") { return true }
                if option == "--" {
                    index += 1
                    break
                }
                if !option.StartsWith("-", StringComparison.Ordinal) { break }
                index += 1
                if PrefixOptionTakesValue(name, option) { index += 1 }
            }
            if name == "env" || name == "sudo" {
                while index < end && words[index].Text.IndexOf('=') > 0 { index += 1 }
            }
            if name == "timeout" { index += 1 }
        }
        return true
    }

    private func IsAssignment(word string) bool {
        let equals = word.IndexOf('=')
        if equals <= 0 || !(char.IsAsciiLetter(word[0]) || word[0] == '_') { return false }
        for index in 1 ... equals {
            if !(char.IsAsciiLetterOrDigit(word[index]) || word[index] == '_') { return false }
        }
        return true
    }

    private func PrefixOptionTakesValue(name string, option string) bool -> switch name {
        case "sudo":
            option is ("-u" or "--user" or "-g" or "--group" or "-h" or "--host" or "-p" or "--prompt" or
                "-C" or "--close-from" or "-D" or "--chdir" or "-R" or "--chroot" or "-T" or "--command-timeout")
        case "env": option is ("-u" or "--unset" or "-C" or "--chdir")
        case "exec": option == "-a"
        case "time": option is ("-f" or "--format" or "-o" or "--output")
        case "timeout": option is ("-s" or "--signal" or "-k" or "--kill-after")
        case "nice": option is ("-n" or "--adjustment")
        case "xargs":
            option is ("-a" or "--arg-file" or "-d" or "--delimiter" or "-E" or "-I" or "-L" or "--max-lines" or
                "-n" or "--max-args" or "-P" or "--max-procs" or "-s" or "--max-chars")
        default: false
    }

    private func AllowsShell(words List[ShellKillToken], start int32, end int32, pipeline int32, name string, depth int32) bool {
        let powershell = name is ("pwsh" or "powershell")
        var checked = false
        for index in start ... end {
            let word = words[index].Text
            let command = if powershell { word.Equals("-c", StringComparison.OrdinalIgnoreCase) ||
                                         word.Equals("-command", StringComparison.OrdinalIgnoreCase) }
                          else { PosixCommandFlag(word) }
            if command && index + 1 < end {
                checked = true
                let payload = words[index + 1]
                if !AllowsText(payload.Text, if powershell { ShellKind.PowerShell } else { ShellKind.Bash }, depth + 1) {
                    return false
                }
            }
        }
        return checked || !MentionsKill(words, pipeline, end, includeSingle: true)
    }

    private func PosixCommandFlag(word string) bool {
        if !word.StartsWith("-", StringComparison.Ordinal) { return false }
        for index in 1 ... word.Length {
            let option = word[index]
            if option == 'c' { return true }
            if !"abefhiklmnprstuvxBCDEHPT".Contains(option) { return false }
        }
        return false
    }

    private func IsKillName(name string) bool -> name is ("kill" or "pkill" or "killall" or "taskkill" or
                                                          "stop-process" or "spps")

    private func MentionsKill(words List[ShellKillToken], start int32, end int32, includeSingle bool) bool {
        for index in start ... end {
            let token = words[index]
            if token.SingleQuoted && !includeSingle { continue }
            let text = token.Text
            var first = 0
            for offset in 0 ... (text.Length + 1) {
                if offset < text.Length && (char.IsLetterOrDigit(text[offset]) || text[offset] is ('-' or '_')) { continue }
                if offset > first && IsKillName(Name(text.Substring(first, offset - first))) { return true }
                first = offset + 1
            }
        }
        return false
    }

    private func ProtectedPids() HashSet[int32]? {
        lock ancestorGate {
            ancestors = ancestors ?? ProcessAncestors.Capture()
            return ancestors
        }
    }

    private func AllowsPids(name string, words List[ShellKillToken], start int32, end int32,
                           protectedPids HashSet[int32]) bool {
        var pidSeen = false
        var expectsPid = false
        var signalSeen = false
        var positional = false
        for index in start ... end {
            let word = words[index].Text
            let lower = word.ToLowerInvariant()
            if !expectsPid {
                if name == "taskkill" && (lower == "/f" || lower == "/t") { continue }
                if name == "stop-process" && lower == "-force" { continue }
                if (name == "taskkill" && lower == "/pid") || (name == "stop-process" && lower == "-id") {
                    expectsPid = true
                    continue
                }
                if name == "taskkill" { return false }
                if name == "kill" && !pidSeen && !positional {
                    if word == "--" {
                        positional = true
                        continue
                    }
                    if !signalSeen && lower is ("-term" or "-kill" or "-int" or "-hup" or "-9" or "-15" or "-2" or "-1") {
                        signalSeen = true
                        continue
                    }
                }
            }
            if !Int32.TryParse(word, NumberStyles.None, CultureInfo.InvariantCulture, out let pid) ||
               pid <= 1 || protectedPids.Contains(pid) { return false }
            pidSeen = true
            expectsPid = false
        }
        return pidSeen && !expectsPid
    }

    private func Name(word string) string {
        let separator = Math.Max(word.LastIndexOf('/'), word.LastIndexOf('\\'))
        let name = word.Substring(separator + 1).ToLowerInvariant()
        return if name.EndsWith(".exe", StringComparison.Ordinal) { name.Substring(0, name.Length - 4) } else { name }
    }

    // This guard only admits literal PID forms; shell permission analysis is a separate boundary.
    private func Tokenize(command string, kind ShellKind, ref offset int32, terminator char, depth int32) ShellKillInput {
        let tokens = List[ShellKillToken]()
        let substitutions = List[ShellKillInput]()
        if depth >= MaxDepth { return ShellKillInput(tokens, substitutions, false, true) }
        let word = StringBuilder()
        var quote = '\0'
        var literal = false
        var single = false
        var visible = false
        var parentheses = 0
        var closed = terminator == '\0'
        var uncertain = false
        while offset < command.Length {
            let ch = command[offset]
            offset += 1
            if quote == '\0' && terminator != '\0' && ch == terminator && parentheses == 0 {
                closed = true
                break
            }
            if quote == '\'' {
                if ch == '\'' { quote = '\0' }
                else { let _ = word.Append(ch) }
                continue
            }
            let next = if offset < command.Length { command[offset] } else { '\0' }
            let backslash = ch == '\\' && kind == ShellKind.Bash &&
                (quote == '\0' || next is ('"' or '\\' or '$' or '`' or '\n'))
            if backslash || (ch == '`' && kind == ShellKind.PowerShell) {
                if next == '\0' {
                    uncertain = true
                } else {
                    offset += 1
                    if next != '\n' {
                        let _ = word.Append(next)
                        literal = true
                        visible = true
                    }
                }
                continue
            }
            if (ch == '$' && next == '(') || (ch == '`' && kind == ShellKind.Bash) {
                if ch == '$' { offset += 1 }
                let nested = Tokenize(command, kind, ref offset, if ch == '$' { ')' } else { '`' }, depth + 1)
                if nested.TooDeep { return nested }
                substitutions.Add(nested)
                let _ = word.Append('$')
                visible = true
                literal = true
                continue
            }
            if quote == '"' {
                if ch == '"' { quote = '\0' }
                else { let _ = word.Append(ch) }
                continue
            }
            if ch is ('\'' or '"') {
                quote = ch
                literal = true
                single = single || ch == '\''
                visible = visible || ch == '"'
                continue
            }
            if ch == '(' { parentheses += 1 }
            else if ch == ')' { parentheses -= 1 }
            if char.IsWhiteSpace(ch) || ch is (';' or '|' or '&' or '(' or ')' or '{' or '}' or ',') {
                FlushWord(tokens, word, literal, single && !visible)
                literal = false
                single = false
                visible = false
                if ch == '|' && (next == '|' || (next == '&' && kind == ShellKind.Bash)) {
                    tokens.Add(ShellKillToken(if next == '|' { "||" } else { "|&" }))
                    offset += 1
                } else if !char.IsWhiteSpace(ch) || ch is ('\r' or '\n') {
                    tokens.Add(ShellKillToken(ch.ToString()))
                }
            } else {
                let _ = word.Append(ch)
                visible = true
            }
        }
        FlushWord(tokens, word, literal, single && !visible && quote == '\0')
        return ShellKillInput(tokens, substitutions, uncertain || quote != '\0' || parentheses != 0 || !closed, false)
    }

    private func FlushWord(tokens List[ShellKillToken], word StringBuilder, literal bool, single bool) {
        if word.Length != 0 || literal {
            tokens.Add(ShellKillToken(word.ToString(), literal, single))
            let _ = word.Clear()
        }
    }
}
