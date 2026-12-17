package Galaxy.Spikes.S6.Cabi

import Galaxy.Base.Time
import System
import System.Collections.Generic
import System.Runtime.InteropServices
import System.Threading

internal class CloseTimeoutState {
    public var Expired bool = false
}

internal class HostRecord {
    public prop Id uint32
    public prop ClockScope RuntimeClockScope
    public prop Argv []uint8
    public prop Env []uint8
    public var ShuttingDown bool = false
    public let ConnectionIds HashSet[uint32] = HashSet[uint32]()

    public init(id uint32, clockScope RuntimeClockScope, argv []uint8, env []uint8) {
        Id = id
        ClockScope = clockScope
        Argv = argv
        Env = env
    }
}

internal unsafe class ConnectionRecord {
    private let gate object = Object()
    private let framer ContentLengthFramer = ContentLengthFramer()
    private let outboundQueue Queue[[]uint8] = Queue[[]uint8]()
    private let onOutbound unmanaged[Cdecl] (nint, *uint8, nuint) -> void
    private let userData nint
    private let clock TimeProvider
    private let isClockHooked bool
    private let currentCallbackId ThreadLocal[uint32]
    private var closing bool = false
    private var reclaimed bool = false
    private var callbackInFlight bool = false
    private let worker Thread

    public prop Id uint32
    public prop ServerId uint32
    public prop ExtSrc []uint8
    public prop ExtName []uint8
    public prop Token []uint8

    public init(
        id uint32,
        serverId uint32,
        clock TimeProvider,
        isClockHooked bool,
        currentCallbackId ThreadLocal[uint32],
        onOutbound unmanaged[Cdecl] (nint, *uint8, nuint) -> void,
        userData nint,
        extSrc []uint8,
        extName []uint8,
        token []uint8
    ) {
        Id = id
        ServerId = serverId
        this.clock = clock
        this.isClockHooked = isClockHooked
        this.currentCallbackId = currentCallbackId
        this.onOutbound = onOutbound
        this.userData = userData
        ExtSrc = extSrc
        ExtName = extName
        Token = token

        worker = Thread(() -> OutboundLoop())
        worker.IsBackground = true
        worker.Name = "cabi-outbound"
        worker.Start()
    }

    public func Write(copiedBytes []uint8) bool {
        var faultTriggered = false
        lock gate {
            if closing || reclaimed {
                return false
            }

            let completedBodies = framer.Feed(copiedBytes)
            for body in completedBodies {
                if IsFaultTrigger(body) {
                    faultTriggered = true
                    break
                }
                let reply = ContentLengthFramer.FormatFrame(body)
                outboundQueue.Enqueue(reply)
                Monitor.PulseAll(gate)
            }
        }

        if faultTriggered {
            throw InvalidOperationException("Simulated internal engine fault.")
        }
        return true
    }

    public func Close(timeout TimeSpan) bool {
        if currentCallbackId.Value == Id {
            return false
        }

        var mustWait = false
        lock gate {
            if reclaimed {
                return false
            }
            closing = true
            outboundQueue.Clear()
            Monitor.PulseAll(gate)
            if !callbackInFlight {
                reclaimed = true
                return true
            }
            mustWait = true
        }

        if mustWait {
            let waitState = CloseTimeoutState()
            using let timer = clock.CreateTimer(
                (_) -> {
                    lock gate {
                        waitState.Expired = true
                        Monitor.PulseAll(gate)
                    }
                },
                nil,
                timeout,
                Timeout.InfiniteTimeSpan
            )
            if isClockHooked {
                Console.Error.WriteLine("GALAXY_S6_CLOSE_WAIT_ARMED")
                Console.Error.Flush()
            }

            lock gate {
                while callbackInFlight && !waitState.Expired {
                    let _ = Monitor.Wait(gate)
                }
                if callbackInFlight || reclaimed {
                    return false
                }
                reclaimed = true
                return true
            }
        }

        return false
    }

    public func JoinWorker() {
        worker.Join()
    }

    private func OutboundLoop() {
        for {
            var nextFrame []uint8 = Array.Empty[uint8]()
            lock gate {
                while !closing && outboundQueue.Count == 0 {
                    let _ = Monitor.Wait(gate)
                }
                if closing {
                    Monitor.PulseAll(gate)
                    return
                }
                nextFrame = outboundQueue.Dequeue()
                callbackInFlight = true
            }

            currentCallbackId.Value = Id
            try {
                DeliverFrame(nextFrame)
            } catch (Exception) {
                // Fault containment: never let an exception escape the dedicated outbound thread.
            } finally {
                currentCallbackId.Value = 0u
                lock gate {
                    callbackInFlight = false
                    Monitor.PulseAll(gate)
                }
            }
        }
    }

    private func DeliverFrame(frame []uint8) {
        if frame.Length == 0 {
            onOutbound(userData, nil, nuint(0))
            return
        }
        fixed ptr *uint8 = frame {
            onOutbound(userData, ptr, nuint(frame.Length))
        }
    }

    private func IsFaultTrigger(body []uint8) bool {
        return body.Length == 5 &&
               body[0] == uint8(102) &&
               body[1] == uint8(97) &&
               body[2] == uint8(117) &&
               body[3] == uint8(108) &&
               body[4] == uint8(116)
    }
}

internal unsafe class CabiRuntime {
    shared {
        private let closeTimeout TimeSpan = TimeSpan.FromSeconds(5)
        private let registryGate object = Object()
        private let hosts Dictionary[uint32, HostRecord] = Dictionary[uint32, HostRecord]()
        private let connections Dictionary[uint32, ConnectionRecord] = Dictionary[uint32, ConnectionRecord]()
        private let currentCallbackId ThreadLocal[uint32] = ThreadLocal[uint32]()
        private var nextServerId uint32 = 0u
        private var nextConnectionId uint32 = 0u

        public func HostStart(argvPtr *uint8, argvLen nuint, envPtr *uint8, envLen nuint) uint32 {
            if !TryCopyNativeBytes(argvPtr, argvLen, out let argv) {
                return 0u
            }
            if !TryCopyNativeBytes(envPtr, envLen, out let env) {
                return 0u
            }

            let clockScope = RuntimeClock.CreateForProcess()
            try {
                lock registryGate {
                    let serverId = AllocateServerIdLocked()
                    hosts[serverId] = HostRecord(serverId, clockScope, argv, env)
                    return serverId
                }
            } catch (Exception) {
                clockScope.Dispose()
                rethrow
            }
        }

        public func HostShutdown(serverId uint32) uint8 {
            if serverId == 0u {
                return uint8(0)
            }

            var host HostRecord? = nil
            var connIdsToClose []uint32 = Array.Empty[uint32]()
            let activeCallbackConn = currentCallbackId.Value

            lock registryGate {
                if !hosts.TryGetValue(serverId, out let found) {
                    return uint8(0)
                }
                if activeCallbackConn != 0u && found.ConnectionIds.Contains(activeCallbackConn) {
                    return uint8(0)
                }
                found.ShuttingDown = true
                host = found
                if found.ConnectionIds.Count > 0 {
                    let list = List[uint32](found.ConnectionIds.Count)
                    for cid in found.ConnectionIds {
                        list.Add(cid)
                    }
                    connIdsToClose = list.ToArray()
                }
            }

            for cid in connIdsToClose {
                if ConnectionClose(cid) == uint8(0) {
                    return uint8(0)
                }
            }

            var removedHost HostRecord? = nil
            lock registryGate {
                if hosts.TryGetValue(serverId, out let current) {
                    if current.ConnectionIds.Count > 0 {
                        return uint8(0)
                    }
                    let _ = hosts.Remove(serverId)
                    removedHost = current
                }
            }

            if let h = removedHost {
                h.ClockScope.Dispose()
                return uint8(1)
            }
            let _ = host
            return uint8(0)
        }

        public func ConnectionOpen(
            serverId uint32,
            onOutbound unmanaged[Cdecl] (nint, *uint8, nuint) -> void,
            userData nint,
            extSrcPtr *uint8,
            extSrcLen nuint,
            extNamePtr *uint8,
            extNameLen nuint,
            tokPtr *uint8,
            tokLen nuint
        ) uint32 {
            if serverId == 0u || nint(onOutbound) == nint(0) {
                return 0u
            }
            if currentCallbackId.Value != 0u {
                return 0u
            }
            if !TryCopyNativeBytes(extSrcPtr, extSrcLen, out let extSrc) {
                return 0u
            }
            if !TryCopyNativeBytes(extNamePtr, extNameLen, out let extName) {
                return 0u
            }
            if !TryCopyNativeBytes(tokPtr, tokLen, out let token) {
                return 0u
            }

            lock registryGate {
                if !hosts.TryGetValue(serverId, out let host) || host.ShuttingDown {
                    return 0u
                }
                let connId = AllocateConnectionIdLocked()
                let conn = ConnectionRecord(
                    connId,
                    serverId,
                    host.ClockScope.Clock,
                    host.ClockScope.IsHooked,
                    currentCallbackId,
                    onOutbound,
                    userData,
                    extSrc,
                    extName,
                    token
                )
                connections[connId] = conn
                let _ = host.ConnectionIds.Add(connId)
                return connId
            }
        }

        public func ConnectionWrite(connectionId uint32, bytesPtr *uint8, bytesLen nuint) uint8 {
            if connectionId == 0u {
                return uint8(0)
            }
            if !TryCopyNativeBytes(bytesPtr, bytesLen, out let copied) {
                return uint8(0)
            }

            var conn ConnectionRecord? = nil
            lock registryGate {
                let _ = connections.TryGetValue(connectionId, out conn)
            }
            if let active = conn {
                return if active.Write(copied) { uint8(1) } else { uint8(0) }
            }
            return uint8(0)
        }

        public func ConnectionClose(connectionId uint32) uint8 {
            if connectionId == 0u {
                return uint8(0)
            }

            var conn ConnectionRecord? = nil
            lock registryGate {
                let _ = connections.TryGetValue(connectionId, out conn)
            }
            if conn == nil {
                return uint8(0)
            }

            let active = conn
            if !active.Close(closeTimeout) {
                return uint8(0)
            }

            lock registryGate {
                let _ = connections.Remove(connectionId)
                if hosts.TryGetValue(active.ServerId, out let host) {
                    let _ = host.ConnectionIds.Remove(connectionId)
                }
            }

            active.JoinWorker()
            return uint8(1)
        }

        private func TryCopyNativeBytes(ptr *uint8, len nuint, out result []uint8) bool {
            result = Array.Empty[uint8]()
            if len == nuint(0) {
                return true
            }
            if ptr == nil || len > nuint(int32.MaxValue) {
                return false
            }
            let count = int32(len)
            let buffer = [count]uint8
            Marshal.Copy(nint(ptr), buffer, 0, count)
            result = buffer
            return true
        }

        private func AllocateServerIdLocked() uint32 {
            for {
                nextServerId += 1u
                if nextServerId != 0u && !hosts.ContainsKey(nextServerId) {
                    return nextServerId
                }
            }
        }

        private func AllocateConnectionIdLocked() uint32 {
            for {
                nextConnectionId += 1u
                if nextConnectionId != 0u && !connections.ContainsKey(nextConnectionId) {
                    return nextConnectionId
                }
            }
        }
    }
}
