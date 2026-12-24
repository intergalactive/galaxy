package Galaxy.Runtime.Core

import Galaxy.Base.Configuration
import Galaxy.Base.Time
import Galaxy.Runtime.Core.Hosting
import System
import System.IO
import System.Threading.Tasks

public shared class RuntimeCore {
    public func CreateDefaultClock() TimeProvider -> TimeProvider.System
    public func CreateStandaloneHostProtocolEngine() IHostProtocolEngine -> StandaloneSessionHost()
    public func CreateLocalExecutionTarget() IExecutionTarget -> LocalExecutionTarget()

    public func HostStartWithOptions(process ProcessScope, argvJson ReadOnlyMemory[uint8]?, envJson ReadOnlyMemory[uint8]?,
                                     options uint32, runtimeModulePath string? = nil) uint32 ->
        EmbeddedHostStart.Start(process, argvJson, envJson, options, Console.Error, EnvironmentKnobRegistry.Process,
            TimeProvider.System, runtimeModulePath: runtimeModulePath)

    public func RedactDiagnostic(process ProcessScope, text string) string -> process.Redaction.RedactLogText(text)

    public func HasRegisteredDiagnosticSecret(process ProcessScope, text string) bool ->
        process.Redaction.HasRegisteredMatch(text)

    public func OpenStandaloneLogging(process ProcessScope, dataDirectory string, logDirectory string?,
                                      level RuntimeLogLevel?, stderr TextWriter, clock TimeProvider) Func[Task]? {
        let logging = process.Logging
        logging.SetCeiling(RuntimeLogLevels.Resolve(level))
        let _ = logging.TryConfigureFile(dataDirectory, logDirectory, false, EnvironmentKnobRegistry.Process, clock, out let file)
        let ownsStderr = logging.TryRegisterStderr(stderr)
        if file == nil && !ownsStderr { return nil }
        return () -> {
            let stderrCompletion = if ownsStderr { logging.StopStderrAsync() } else { Task.CompletedTask }
            return if let sink = file { Task.WhenAll(stderrCompletion, sink.StopAsync()) } else { stderrCompletion }
        }
    }
}
