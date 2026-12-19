package Galaxy.ProcessSupport

import System.Text

internal shared class WindowsArgumentEscaper {
    internal func AppendQuotedArgument(sb StringBuilder, arg string) {
        if arg.Length == 0 {
            let _ = sb.Append("\"\"")
            return
        }
        var needsQuotes = false
        for i in 0 ... arg.Length {
            let ch = arg[i]
            if ch == ' ' || ch == '\t' || ch == '\n' || ch == '\r' || ch == '\v' || ch == '"' {
                needsQuotes = true
                break
            }
        }
        if !needsQuotes {
            let _ = sb.Append(arg)
            return
        }

        let _ = sb.Append('"')
        var backslashes = 0
        for i in 0 ... arg.Length {
            let ch = arg[i]
            if ch == '\\' {
                backslashes += 1
            } else if ch == '"' {
                let _ = sb.Append('\\', backslashes * 2 + 1)
                let _ = sb.Append('"')
                backslashes = 0
            } else {
                if backslashes > 0 {
                    let _ = sb.Append('\\', backslashes)
                    backslashes = 0
                }
                let _ = sb.Append(ch)
            }
        }
        if backslashes > 0 {
            let _ = sb.Append('\\', backslashes * 2)
        }
        let _ = sb.Append('"')
    }
}
