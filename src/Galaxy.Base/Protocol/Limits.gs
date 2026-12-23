package Galaxy.Base.Protocol

import Galaxy.Shared
import System

public shared class Limits {
    public const ProtocolVersion int32 = 1
    public const MinimumProtocolVersion int32 = 1
    public const MaxTcpConnections int32 = 128
    public const MaxWebSocketConnections int32 = 128
    public const MaxLocalSocketConnections int32 = 128
    public const StdioReadChunkBytes int32 = 64 * 1024
    public const StreamWriteChunkBytes int32 = StdioReadChunkBytes
    public const MaxHeaderBlockBytes int32 = 64 * 1024
    public const MaxWebSocketUpgradeHeaderBytes int32 = 64 * 1024
    public const MaxNdjsonLineBytes int32 = 256 * 1024 * 1024
    public const MaxContentLengthBodyBytes int32 = 256 * 1024 * 1024
    public const MaxWebSocketMessageBytes int32 = 256 * 1024 * 1024
    public const MaxJsonNestingDepth int32 = JsonNesting.RuntimeLimit
    public const MaxRawRequestIdBytes int32 = 4_096
    public const MaxRetainedRequestBytesPerConnection int32 = 256 * 1024 * 1024
    public const RetainedRequestOverheadBytes int32 = 4 * 1024
    public const MaxFramesPerWriteWake int32 = 64
    public const OutboundQueueSoftLimitBytes int32 = 8 * 1024 * 1024
    public const OutboundQueueHardLimitBytes int32 = 64 * 1024 * 1024

    public prop StreamWriteStallDeadline TimeSpan -> TimeSpan.FromSeconds(15)
    public prop PartialWriteRetryDelay TimeSpan -> TimeSpan.FromMilliseconds(5)
    public prop ReadPollInterval TimeSpan -> TimeSpan.FromMilliseconds(100)
    public prop StdioSupervisionInterval TimeSpan -> TimeSpan.FromMilliseconds(250)
    public prop WebSocketUpgradeDeadline TimeSpan -> TimeSpan.FromSeconds(10)
    public prop WebSocketPingAfterIdle TimeSpan -> TimeSpan.FromSeconds(30)
    public prop WebSocketCloseAfterPingSilence TimeSpan -> TimeSpan.FromSeconds(30)
    public prop SdkTcpConnectTimeout TimeSpan -> TimeSpan.FromSeconds(10)

    public const ConnectionCloseAttempts int32 = 30
    public prop ConnectionCloseAttemptTimeout TimeSpan -> TimeSpan.FromSeconds(1)
    public prop ConnectionCloseTotalTimeout TimeSpan -> TimeSpan.FromTicks(ConnectionCloseAttemptTimeout.Ticks * ConnectionCloseAttempts)
    public prop ConnectionCloseCleanupTimeout TimeSpan -> TimeSpan.FromSeconds(5)
    public prop CAbiCloseQuiesceTimeout TimeSpan -> TimeSpan.FromSeconds(5)
    public prop ServerShutdownTimeout TimeSpan -> TimeSpan.FromSeconds(30)
    public prop AbortedShutdownDrainTimeout TimeSpan -> TimeSpan.FromSeconds(5)
    public prop ParseErrorAndPostShutdownFlushTimeout TimeSpan -> TimeSpan.FromSeconds(5)
    public prop FatalLimitFlushTimeout TimeSpan -> ParseErrorAndPostShutdownFlushTimeout
    public prop RequestCloseGrace TimeSpan -> TimeSpan.FromMilliseconds(25)
    public prop RequestDrainTimeout TimeSpan -> TimeSpan.FromSeconds(5)
    internal prop ConnectionFlushTimeout TimeSpan -> TimeSpan.FromSeconds(5)
    internal prop WriterJoinAfterSealTimeout TimeSpan -> TimeSpan.FromSeconds(5)
    public prop NotificationDrainTimeout TimeSpan -> TimeSpan.FromSeconds(5)
    public prop EventForwardingDrainTimeout TimeSpan -> TimeSpan.FromSeconds(5)
    public prop SessionHostEventDeliveryDeadline TimeSpan -> TimeSpan.FromSeconds(120)

    public prop DaemonRegistryHeartbeatInterval TimeSpan -> TimeSpan.FromSeconds(60)
    public prop DaemonRegistryStaleness TimeSpan -> TimeSpan.FromMinutes(5)
    public prop DefaultDaemonIdleExitTimeout TimeSpan -> TimeSpan.FromSeconds(900)
    public prop DaemonOwnerlessSessionTimeout TimeSpan -> TimeSpan.FromSeconds(1800)
    public prop DefaultOwnerlessSessionTimeout TimeSpan -> TimeSpan.Zero
    public prop DefaultSessionIdleTimeout TimeSpan -> TimeSpan.Zero
    public prop IdleSweepIntervalCap TimeSpan -> TimeSpan.FromMinutes(5)
    public prop SessionLockAcquisitionTimeout TimeSpan -> TimeSpan.FromSeconds(30)

    public const DeliveredEventDedupHistorySize int32 = 10_000
    public const MaxEventLogReadCount int32 = 1000
    public const DefaultEventLogReadCount int32 = 200
    public prop EventLogReadWaitCap TimeSpan -> TimeSpan.FromMilliseconds(30_000)
    public const PersistedEventPageSoftBudgetBytes int32 = 1024 * 1024

    public prop SessionFilesystemRequestTimeout TimeSpan -> TimeSpan.FromSeconds(600)
    public prop ResolveProxyCacheLifetime TimeSpan -> TimeSpan.FromSeconds(5)
    public prop SkillProviderRequestTimeout TimeSpan -> TimeSpan.FromSeconds(30)
    public prop ExtensionLaunchProviderDeadline TimeSpan -> TimeSpan.FromSeconds(15)
    public const MaxAskpassReplyBytes int32 = 16 * 1024

    public const ProcessLogSegmentBytes int32 = 10 * 1024 * 1024
    public const ProcessLogArchiveCount int32 = 4
    public prop LogRetentionAge TimeSpan -> TimeSpan.FromDays(7)
    public const LogRetentionFileCount int32 = 50
    public prop LogActivityWindow TimeSpan -> TimeSpan.FromHours(1)
    public prop LogHeartbeatInterval TimeSpan -> TimeSpan.FromMinutes(15)
    public prop MemoryReleaseCooldown TimeSpan -> TimeSpan.FromSeconds(30)
}
