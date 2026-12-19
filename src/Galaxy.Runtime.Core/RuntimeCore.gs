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

    public func RedactDiagnostic(process ProcessScope, text string) string -> process.Redaction.RedactLogText(text)

    public func OpenStandaloneLogging(process ProcessScope, dataDirectory string, logDirectory string?,
                                      level RuntimeLogLevel?, stderr TextWriter, clock TimeProvider) Func[Task]? {
        let logging = process.Logging
        logging.SetCeiling(RuntimeLogLevels.Resolve(level))
        let _ = logging.TryRegisterStderr(stderr)
        let _ = logging.TryConfigureFile(dataDirectory, logDirectory, false, EnvironmentKnobRegistry.Process, clock, out let file)
        if let sink = file { return () -> sink.StopAsync() }
        return nil
    }
}
