package Galaxy.Base.Replay

import Galaxy.Base.Configuration
import Galaxy.Base.Redaction
import System
import System.Collections.Generic
import System.Text.Json

public sealed class ReplayComponent {
    private let create Func[LaunchConfiguration, RedactionFilter, IModelReplay?]

    internal init(create Func[LaunchConfiguration, RedactionFilter, IModelReplay?]) { this.create = create }

    internal func Open(launch LaunchConfiguration, filter RedactionFilter) IModelReplay? -> create(launch, filter)
}

internal sealed class RequestImageOrigins {
    internal let Relocations Dictionary[int32, RelocatedImageOrigin] = Dictionary[int32, RelocatedImageOrigin]()
    internal let SourceCounts Dictionary[int32, int32] = Dictionary[int32, int32]()
}

internal data class ModelReplayReply(Message RecordedMessage? = nil, Error ErrorReply? = nil, Hold bool = false)

internal interface IModelReplay {
    func Find(request JsonElement, images RequestImageOrigins?, workingDirectory string) ModelReplayReply?;
    func Capture(request JsonElement, images RequestImageOrigins?, workingDirectory string, reply ModelReplayReply);
    func Flush();
}
