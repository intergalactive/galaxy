package Galaxy.Runtime.Host

import Galaxy.Base
import Galaxy.Base.Configuration
import Galaxy.Base.Redaction
import Galaxy.Base.Strings
import Galaxy.Base.Time
import Galaxy.Runtime
import Galaxy.Runtime.Core
import System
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
            let escaped = LaunchDiagnostic.Escape(value)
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
