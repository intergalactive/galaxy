package Galaxy.Runtime.Core

import Galaxy.Base.Processes
import System
import System.Collections.Generic
import System.Globalization
import System.Text

internal data class ShellKillToken(Text string, Quoted bool) {
    internal prop Separator bool -> !Quoted && Text is (";" or "|" or "&" or "(" or ")" or "`" or "\r" or "\n")
}

internal shared class ShellKillGuard {
    private let ancestorGate object = Object()
    private var ancestors HashSet[int32]?

    internal func Allows(command string, kind ShellKind) bool {
        let words = Tokenize(command)
        var start = 0
        for end in 0 ... words.Count {
            if words[end].Separator {
                if !AllowsCommand(words, start, end, kind) { return false }
                start = end + 1
            }
        }
        return AllowsCommand(words, start, words.Count, kind)
    }

    private func AllowsCommand(words List[ShellKillToken], start int32, end int32, kind ShellKind) bool {
        var index = start
        var literalOperands = true
        while index < end {
            let name = Name(words[index].Text)
            if name is ("pkill" or "killall") { return false }
            if name is ("kill" or "taskkill" or "stop-process" or "spps") {
                if !literalOperands { return false }
                guard let protectedPids = ProtectedPids() else { return false }
                let form = if name == "spps" || (name == "kill" && kind == ShellKind.PowerShell) { "stop-process" } else { name }
                return AllowsPids(form, words, index + 1, end, protectedPids)
            }
            if name is ("bash" or "sh" or "dash" or "zsh" or "ksh" or "pwsh" or "powershell") {
                return AllowsShell(words, index + 1, end, name)
            }
            if name is not ("sudo" or "env" or "nohup" or "exec" or "command" or "builtin" or
                "time" or "timeout" or "nice" or "setsid" or "xargs") { return true }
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

    private func AllowsShell(words List[ShellKillToken], start int32, end int32, name string) bool {
        let powershell = name is ("pwsh" or "powershell")
        for index in start ... end {
            let word = words[index].Text
            if !word.StartsWith("-", StringComparison.Ordinal) || word == "--" { break }
            let command = if powershell { word.Equals("-c", StringComparison.OrdinalIgnoreCase) ||
                                         word.Equals("-command", StringComparison.OrdinalIgnoreCase) }
                          else { !word.StartsWith("--", StringComparison.Ordinal) && word.Contains('c') }
            if command && index + 1 < end {
                let payload = words[index + 1].Text
                return Allows(payload, if powershell { ShellKind.PowerShell } else { ShellKind.Bash })
            }
        }
        return true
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
    private func Tokenize(command string) List[ShellKillToken] {
        let tokens = List[ShellKillToken]()
        let word = StringBuilder()
        var quote = '\0'
        var quoted = false
        for ch in command {
            if quote != '\0' {
                if ch == quote { quote = '\0' }
                else { let _ = word.Append(ch) }
                continue
            }
            if ch is ('\'' or '"') {
                quote = ch
                quoted = true
                continue
            }
            if char.IsWhiteSpace(ch) || ch is (';' or '|' or '&' or '(' or ')' or '`' or ',') {
                if word.Length != 0 || quoted {
                    tokens.Add(ShellKillToken(word.ToString(), quoted))
                    let _ = word.Clear()
                    quoted = false
                }
                if !char.IsWhiteSpace(ch) || ch is ('\r' or '\n') { tokens.Add(ShellKillToken(ch.ToString(), false)) }
            } else { let _ = word.Append(ch) }
        }
        if word.Length != 0 || quoted { tokens.Add(ShellKillToken(word.ToString(), quoted)) }
        return tokens
    }
}
