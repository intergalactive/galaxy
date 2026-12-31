package Galaxy.Runtime.Core

import Galaxy.Base.Strings
import Galaxy.Contracts
import Galaxy.Runtime.Core.Events
import System
import System.Threading.Channels
import System.Threading.Tasks

internal sealed class ShellLifecyclePublisher {
    private let queue Channel[Func[ShellCompletion?]?] =
        Channel.CreateUnbounded[Func[ShellCompletion?]?]()
    private let publish Func[EventEmission, Task]?
    private let notify Action[ShellCompletion]?
    private let warn Action[string]?
    private let pump Task

    internal init(publish Func[EventEmission, Task]?, notify Action[ShellCompletion]?, warn Action[string]?) {
        this.publish = publish
        this.notify = notify
        this.warn = warn
        pump = PumpAsync()
    }

    internal func Changed() {
        if publish != nil { let _ = queue.Writer.TryWrite(nil) }
    }

    internal func Notify(read Func[ShellCompletion?]) {
        if notify != nil { let _ = queue.Writer.TryWrite(read) }
    }

    internal func CloseAsync() Task {
        let _ = queue.Writer.TryComplete()
        return pump
    }

    private async func PumpAsync() Task {
        while await queue.Reader.WaitToReadAsync().ConfigureAwait(false) {
            while queue.Reader.TryRead(out let read) {
                try {
                    if read == nil {
                        let builder = SessionBackgroundTasksChangedEventBuilder()
                        await publish!!.Invoke(EventEmission(builder.EventType, builder.BuildRawData(), true)).ConfigureAwait(false)
                    } else if let completion = read() {
                        notify?.Invoke(completion)
                    }
                } catch (Exception) {
                    try { warn?.Invoke(ShellDiagnosticStrings.LifecyclePublicationFailed) } catch (Exception) { }
                }
            }
        }
    }
}
