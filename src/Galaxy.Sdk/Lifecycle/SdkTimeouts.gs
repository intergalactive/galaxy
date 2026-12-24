package Galaxy.Sdk

internal shared class SdkTimeouts {
    internal const SendAndWaitMilliseconds int32 = 60000
    internal const ConnectHandshakeMilliseconds int32 = 30000
    internal const ReadinessLineMilliseconds int32 = 30000
    internal const TransportConnectMilliseconds int32 = 10000
    internal const StderrDrainMilliseconds int32 = 5000
    internal const DetachBudgetMilliseconds int32 = 10000
    internal const FirstDetachRetryMilliseconds int32 = 100
    internal const SecondDetachRetryMilliseconds int32 = 200
    internal const RuntimeShutdownMilliseconds int32 = 10000
    internal const SocketCloseMilliseconds int32 = 10000
    internal const ProcessExitMilliseconds int32 = 10000
    internal const KilledProcessExitMilliseconds int32 = 10000
    internal const StartupExitObservationMilliseconds int32 = 100
    internal const StdoutExitDrainMilliseconds int32 = 5000
    internal const SessionDispatchDrainMilliseconds int32 = 10000
    internal const InitializationCleanupMilliseconds int32 = 10000
    internal const FirstRecoveryBackoffMilliseconds int32 = 1000
    internal const SecondRecoveryBackoffMilliseconds int32 = 2000
    internal const ThirdRecoveryBackoffMilliseconds int32 = 4000
    internal const RecoveringSessionWaitMilliseconds int32 = 30000
}
