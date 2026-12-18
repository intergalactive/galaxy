package Galaxy.Spikes.S6.Cabi

import System
import System.Runtime.CompilerServices
import System.Runtime.InteropServices

public unsafe class NativeExports {
    shared {
        @UnmanagedCallersOnly(EntryPoint: "galaxy_runtime_host_start", CallConvs: []Type{typeof(CallConvCdecl)})
        public func HostStart(argvPtr *uint8, argvLen nuint, envPtr *uint8, envLen nuint) uint32 {
            try {
                return CabiRuntime.HostStart(argvPtr, argvLen, envPtr, envLen)
            } catch (Exception) {
                return 0u
            }
        }

        @UnmanagedCallersOnly(EntryPoint: "galaxy_runtime_host_shutdown", CallConvs: []Type{typeof(CallConvCdecl)})
        public func HostShutdown(serverId uint32) uint8 {
            try {
                return CabiRuntime.HostShutdown(serverId)
            } catch (Exception) {
                return uint8(0)
            }
        }

        @UnmanagedCallersOnly(EntryPoint: "galaxy_runtime_connection_open", CallConvs: []Type{typeof(CallConvCdecl)})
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
            try {
                return CabiRuntime.ConnectionOpen(
                    serverId,
                    onOutbound,
                    userData,
                    extSrcPtr,
                    extSrcLen,
                    extNamePtr,
                    extNameLen,
                    tokPtr,
                    tokLen
                )
            } catch (Exception) {
                return 0u
            }
        }

        @UnmanagedCallersOnly(EntryPoint: "galaxy_runtime_connection_write", CallConvs: []Type{typeof(CallConvCdecl)})
        public func ConnectionWrite(connectionId uint32, bytesPtr *uint8, bytesLen nuint) uint8 {
            try {
                return CabiRuntime.ConnectionWrite(connectionId, bytesPtr, bytesLen)
            } catch (Exception) {
                return uint8(0)
            }
        }

        @UnmanagedCallersOnly(EntryPoint: "galaxy_runtime_connection_close", CallConvs: []Type{typeof(CallConvCdecl)})
        public func ConnectionClose(connectionId uint32) uint8 {
            try {
                return CabiRuntime.ConnectionClose(connectionId)
            } catch (Exception) {
                return uint8(0)
            }
        }
    }
}
