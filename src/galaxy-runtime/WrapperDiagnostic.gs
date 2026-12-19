package Galaxy.Runtime.Host

import Galaxy.Base
import Galaxy.Base.Redaction
import Galaxy.Base.Strings
import Galaxy.Base.Time
import Galaxy.Runtime
import Galaxy.Runtime.Core
import System
import System.Globalization
import System.IO
import System.Text
import System.Threading.Tasks

internal class WrapperDiagnostic {
    internal let Id string
    private let slotName string?
    private let slotValue string
    private let variant int32

    internal init(id string, slotName string? = nil, slotValue string = "", variant int32 = 0) {
        Id = id
        this.slotName = slotName
        this.slotValue = slotValue
        this.variant = variant
    }

    internal func Report(stderr TextWriter) int32 {
        let text = if let name = slotName {
            let value = RuntimeCore.RedactDiagnostic(RuntimeHost.Process, slotValue)
            let escaped = Escape(value)
            let safe = if escaped != value && RuntimeCore.HasRegisteredDiagnosticSecret(RuntimeHost.Process, escaped) {
                RedactionFilter.Marker
            } else { escaped }
            InterfaceStrings.Format(Id, variant, []StringSlot{StringSlot(name, safe)})
        } else {
            InterfaceStrings.Format(Id, variant)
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
    internal async func RunAsync(args []string, stdout TextWriter, stderr TextWriter? = nil) Task[int32] {
        if args.Length == 1 && args[0] == "--build-identity" {
            stdout.WriteLine(BuildIdentityFormatting.ToJson())
            return 0
        }
        let (launch, diagnostic) = WrapperArguments.Parse(args)
        if diagnostic != nil {
            return if stderr == nil { diagnostic.ReportToProcess() } else { diagnostic.Report(stderr) }
        }
        if let plan = launch {
            if let dataDirectory = plan.DataDirectory {
                let writer = stderr ?? Console.Error
                using let clock = RuntimeClock.CreateForProcess()
                var close Func[Task]? = nil
                try {
                    close = RuntimeCore.OpenStandaloneLogging(RuntimeHost.Process, dataDirectory, plan.LogDirectory,
                        plan.LogLevel, writer, clock.Clock)
                } catch (error Exception) {
                    let _ = WrapperDiagnostic("S01-027", "error", error.Message, 2).Report(writer)
                }
                if let stop = close {
                    // This wrapper has no server lifetime yet.
                    try {
                        let completion = stop()
                        await completion.WaitAsync(TimeSpan.FromSeconds(1), clock.Clock).ConfigureAwait(false)
                    } catch (error Exception) {
                        let _ = WrapperDiagnostic("S01-027", "error", error.Message, 3).Report(writer)
                    }
                }
            }
        }
        return 0
    }
}
