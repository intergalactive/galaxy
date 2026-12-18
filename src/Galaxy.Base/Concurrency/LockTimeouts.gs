package Galaxy.Base.Concurrency

import Galaxy.Base.Protocol
import System

public shared class LockTimeouts {
    // 04 §8.1, 01 §8.6 P9: per-session reader/writer lock acquisition timeout.
    public prop SessionLock TimeSpan -> Limits.SessionLockAcquisitionTimeout

    // 04 §8.1: workspace creation mutex acquisition timeout.
    public prop WorkspaceLock TimeSpan -> TimeSpan.FromSeconds(5)

    // 04 §8.1: per-path file lock acquisition timeout.
    public prop PerPathFileLock TimeSpan -> TimeSpan.FromSeconds(5)

    // 04 §8.2: cross-process operation lock deadline and retry interval.
    public prop OperationLock TimeSpan -> TimeSpan.FromSeconds(30)
    public prop OperationLockRetryInterval TimeSpan -> TimeSpan.FromMilliseconds(25)

    // 04 §8.3: client-metadata lock wait timeout and retry interval.
    public prop ClientMetadataLock TimeSpan -> TimeSpan.FromSeconds(5)
    public prop ClientMetadataRetryInterval TimeSpan -> TimeSpan.FromMilliseconds(50)

    // 01 §5.5, §9.3: C ABI outbound callback quiesce budget per close call.
    public prop OutboundClose TimeSpan -> Limits.CAbiCloseQuiesceTimeout
}
