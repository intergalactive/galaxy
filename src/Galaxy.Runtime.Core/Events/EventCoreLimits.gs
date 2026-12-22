package Galaxy.Runtime.Core.Events

import Galaxy.Base.Protocol

internal shared class EventCoreLimits {
    internal const BroadcastCapacity int32 = 1_024
    internal const PendingPublications int32 = 4_096
    internal const RecordNesting int32 = Limits.MaxJsonNestingDepth
}
