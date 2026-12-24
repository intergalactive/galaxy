package Galaxy.Runtime.Core.Events

import Galaxy.Base.Protocol

internal shared class EventCoreLimits {
    internal const BroadcastCapacity int32 = 1_024
    internal const PendingPublications int32 = 4_096
    internal const PendingDeliveryEntries int32 = 4_096
    internal const PendingDeliveryBytes int64 = 64 * 1024 * 1024
    internal const DeliveryBatchSize int32 = 32
    internal const RecordNesting int32 = Limits.MaxJsonNestingDepth
}
