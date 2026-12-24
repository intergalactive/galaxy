package Galaxy.Base.Concurrency

import System
import System.Globalization
import System.Threading

public shared class DedicatedThreadNames {
    public const CabiOutbound string = "cabi-outbound"
    public const RuntimeHostStart string = "runtime-host-start"
    public const RuntimeStdio string = "runtime-stdio"
    public const RuntimeTcpPrefix string = "runtime-tcp-"
    public const ProcessLogHeartbeat string = "process-log-heartbeat"
    public const ProcessLogRetention string = "process-log-retention"
    public const TokenizerWarmup string = "o200k-warmup"

    public func RuntimeTcp(id string) string {
        ArgumentException.ThrowIfNullOrWhiteSpace(id, "id")
        return "$RuntimeTcpPrefix$id"
    }

    public func RuntimeTcp(id int32) string {
        if id < 0 {
            throw ArgumentOutOfRangeException("id", "TCP thread identifier must be non-negative.")
        }
        return "$RuntimeTcpPrefix${id.ToString(CultureInfo.InvariantCulture)}"
    }

    public func RuntimeTcp(id int64) string {
        if id < 0L {
            throw ArgumentOutOfRangeException("id", "TCP thread identifier must be non-negative.")
        }
        return "$RuntimeTcpPrefix${id.ToString(CultureInfo.InvariantCulture)}"
    }
}

public shared class DedicatedThreadFactory {
    public func Create(
        name string,
        entry ThreadStart,
        isBackground bool = true,
        maxStackSize int32 = 0
    ) Thread {
        ArgumentException.ThrowIfNullOrWhiteSpace(name, "name")
        ArgumentNullException.ThrowIfNull(entry, "entry")
        if maxStackSize < 0 {
            throw ArgumentOutOfRangeException("maxStackSize", "Stack size must be non-negative.")
        }
        let thread = Thread(ThreadStart(() -> {
            using let reset = LockOwnerScope.ResetForIndependentWork()
            entry()
        }), maxStackSize)
        thread.Name = name
        thread.IsBackground = isBackground
        return thread
    }

    public func Create(
        name string,
        entry ParameterizedThreadStart,
        isBackground bool = true,
        maxStackSize int32 = 0
    ) Thread {
        ArgumentException.ThrowIfNullOrWhiteSpace(name, "name")
        ArgumentNullException.ThrowIfNull(entry, "entry")
        if maxStackSize < 0 {
            throw ArgumentOutOfRangeException("maxStackSize", "Stack size must be non-negative.")
        }
        let thread = Thread(ParameterizedThreadStart(parameter -> {
            using let reset = LockOwnerScope.ResetForIndependentWork()
            entry(parameter)
        }), maxStackSize)
        thread.Name = name
        thread.IsBackground = isBackground
        return thread
    }

    public func Start(
        name string,
        entry ThreadStart,
        isBackground bool = true,
        maxStackSize int32 = 0
    ) Thread {
        let thread = Create(name, entry, isBackground, maxStackSize)
        thread.Start()
        return thread
    }

    public func Start(
        name string,
        entry ParameterizedThreadStart,
        parameter object?,
        isBackground bool = true,
        maxStackSize int32 = 0
    ) Thread {
        let thread = Create(name, entry, isBackground, maxStackSize)
        thread.Start(parameter)
        return thread
    }
}
