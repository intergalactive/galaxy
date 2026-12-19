package Galaxy.Runtime.Host

import Galaxy.Base
import Galaxy.Base.Strings
import System
import System.Globalization
import System.IO
import System.Text

internal class WrapperDiagnostic {
    internal let Id string
    private let slotName string?
    private let slotValue string

    internal init(id string, slotName string? = nil, slotValue string = "") {
        Id = id
        this.slotName = slotName
        this.slotValue = slotValue
    }

    internal func Report(stderr TextWriter) int32 {
        let text = if let name = slotName {
            InterfaceStrings.Format(Id, []StringSlot{StringSlot(name, Escape(slotValue))})
        } else {
            InterfaceStrings.Format(Id)
        }
        stderr.WriteLine("galaxy-runtime: " + text)
        return 1
    }

    internal func ReportToProcess() int32 -> ReportUtf8(Console.OpenStandardError())

    internal func ReportUtf8(stream Stream) int32 {
        using let stderr = StreamWriter(stream, UTF8Encoding(false, true), 1024, true)
        return Report(stderr)
    }

    shared {
        private func Escape(value string) string {
            let text = StringBuilder(value.Length)
            for var i = 0; i < value.Length; i++ {
                let c = value[i]
                switch c {
                    case '\\': text.Append("\\\\")
                    case '"': text.Append("\\\"")
                    case '\n': text.Append("\\n")
                    case '\r': text.Append("\\r")
                    case '\t': text.Append("\\t")
                    default: {
                        let code = int32(c)
                        if char.IsHighSurrogate(c) && i + 1 < value.Length && char.IsLowSurrogate(value[i + 1]) {
                            text.Append(c).Append(value[i + 1])
                            i += 1
                            continue
                        }
                        if char.IsSurrogate(c) || code <= 0x1F || (code >= 0x7F && code <= 0x9F) ||
                            code == 0x2028 || code == 0x2029 {
                            text.Append("\\u").Append(code.ToString("X4", CultureInfo.InvariantCulture))
                        } else {
                            text.Append(c)
                        }
                    }
                }
            }
            return text.ToString()
        }
    }
}

internal shared class WrapperCommand {
    internal func Run(args []string, stdout TextWriter, stderr TextWriter? = nil) int32 {
        if args.Length == 1 && args[0] == "--build-identity" {
            stdout.WriteLine(BuildIdentityFormatting.ToJson())
            return 0
        }
        let (_, diagnostic) = WrapperArguments.Parse(args)
        if diagnostic != nil {
            return if stderr == nil { diagnostic.ReportToProcess() } else { diagnostic.Report(stderr) }
        }
        return 0
    }
}
