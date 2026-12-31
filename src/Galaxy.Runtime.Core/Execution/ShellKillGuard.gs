package Galaxy.Runtime.Core

import Galaxy.Base.Processes
import System
import System.Collections.Generic
import System.Globalization
import System.Text

internal shared class ShellKillGuard {
    private let capture Func[HashSet[int32]?] = () -> ProcessAncestors.Capture()
    private let ancestors Lazy[HashSet[int32]?] = Lazy[HashSet[int32]?](capture)

    internal func Allows(command string, kind ShellKind) bool {
        let words = Tokenize(command)
        for index in 0 ... words.Count {
            let name = Name(words[index])
            if name is not ("kill" or "pkill" or "killall" or "taskkill" or "stop-process" or "spps") { continue }
            if name is ("pkill" or "killall") || index != 0 { return false }
            let protectedPids = ancestors.Value
            if protectedPids == nil { return false }
            let form = if name == "spps" || (name == "kill" && kind == ShellKind.PowerShell) { "stop-process" } else { name }
            return AllowsPids(form, words, protectedPids)
        }
        return true
    }

    private func AllowsPids(name string, words List[string], protectedPids HashSet[int32]) bool {
        var pidSeen = false
        var expectsPid = false
        var signalSeen = false
        var positional = false
        for index in 1 ... words.Count {
            let word = words[index]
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
    private func Tokenize(command string) List[string] {
        let tokens = List[string]()
        let word = StringBuilder()
        for ch in command {
            if ch is ('\'' or '"') { continue }
            if char.IsWhiteSpace(ch) || ch is (';' or '|' or '&' or '(' or ')' or '`' or ',') {
                if word.Length != 0 {
                    tokens.Add(word.ToString())
                    let _ = word.Clear()
                }
                if !char.IsWhiteSpace(ch) || ch is ('\r' or '\n') { tokens.Add(ch.ToString()) }
            } else { let _ = word.Append(ch) }
        }
        if word.Length != 0 { tokens.Add(word.ToString()) }
        return tokens
    }
}
