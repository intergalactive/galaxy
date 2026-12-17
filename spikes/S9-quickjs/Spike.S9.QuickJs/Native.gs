package Galaxy.Spikes.S9

import System.Runtime.InteropServices

internal unsafe class Native {
    shared {
        @DllImport("s9_quickjs", EntryPoint: "s9_open", CallingConvention: CallingConvention.Cdecl)
        public func Open(
            heap uint32, stack uint32, enableHost int32, state nint,
            interrupt nint, request nint
        ) nint;

        @DllImport("s9_quickjs", EntryPoint: "s9_start", CallingConvention: CallingConvention.Cdecl)
        public func Start(engine nint, setup nint, script nint) int32;

        @DllImport("s9_quickjs", EntryPoint: "s9_step", CallingConvention: CallingConvention.Cdecl)
        public func Step(engine nint) int32;

        @DllImport("s9_quickjs", EntryPoint: "s9_reply", CallingConvention: CallingConvention.Cdecl)
        public func Reply(engine nint, reject int32, payload nint) int32;

        @DllImport("s9_quickjs", EntryPoint: "s9_text", CallingConvention: CallingConvention.Cdecl)
        public func Text(engine nint, out byteLength nuint) *uint8;

        @DllImport("s9_quickjs", EntryPoint: "s9_close", CallingConvention: CallingConvention.Cdecl)
        public func Close(engine nint);
    }
}
