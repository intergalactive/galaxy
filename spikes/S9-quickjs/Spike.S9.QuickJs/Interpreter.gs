package Galaxy.Spikes.S9

import System
import System.Collections.Generic
import System.Globalization
import System.IO
import System.Runtime.CompilerServices
import System.Runtime.InteropServices
import System.Text
import System.Threading
import System.Threading.Tasks

internal data class Evaluation(Success bool, Text string, Active TimeSpan)
internal data class HostRequest(Name string, Json string)

internal unsafe class Interpreter {
    private let clock TimeProvider
    private let pac bool
    private let limit TimeSpan
    private let dispatch Func[string, string, string]
    private let onPoll Action?
    private let requests Queue[HostRequest] = Queue[HostRequest]()
    private var active TimeSpan = TimeSpan.Zero
    private var started int64 = 0L

    private init(clock TimeProvider, pac bool, dispatch Func[string, string, string], onPoll Action?) {
        this.clock = clock
        this.pac = pac
        this.dispatch = dispatch
        this.onPoll = onPoll
        limit = TimeSpan.FromSeconds(if pac { 5 } else { 1 })
    }

    shared {
        public func Evaluate(body string, clock TimeProvider, pac bool, dispatch Func[string, string, string], onPoll Action?) Evaluation {
            let result = TaskCompletionSource[Evaluation](TaskCreationOptions.RunContinuationsAsynchronously)
            // Leave ample native and managed headroom beyond the engine's stack limit.
            let worker = Thread(() -> {
                try {
                    result.SetResult(Interpreter(clock, pac, dispatch, onPoll).Run(body))
                } catch (ex Exception) {
                    result.SetException(ex)
                }
            }, 8 * 1024 * 1024)
            worker.Name = "S9 QuickJS"
            worker.Start()
            worker.Join()
            return result.Task.GetAwaiter().GetResult()
        }

        private func Owner(state nint) Interpreter {
            if GCHandle.FromIntPtr(state).Target is Interpreter owner {
                return owner
            }
            throw InvalidOperationException("Interpreter is no longer available.")
        }

        @UnmanagedCallersOnly(CallConvs: []Type{typeof(CallConvCdecl)})
        private func Interrupt(state nint) int32 {
            try {
                let owner = Owner(state)
                owner.onPoll?.Invoke()
                return if owner.Elapsed() >= owner.limit { 1 } else { 0 }
            } catch (Exception) {
                return 1
            }
        }

        @UnmanagedCallersOnly(CallConvs: []Type{typeof(CallConvCdecl)})
        private func Request(state nint, name nint, json nint) int32 {
            try {
                let owner = Owner(state)
                owner.requests.Enqueue(HostRequest(Marshal.PtrToStringUTF8(name)!!, Marshal.PtrToStringUTF8(json)!!))
                return 1
            } catch (Exception) {
                return 0
            }
        }
    }

    private func Elapsed() TimeSpan -> active + clock.GetElapsedTime(started)

    private func Run(body string) Evaluation {
        if body.Contains('\0') {
            throw ArgumentException("Embedded NUL in script.")
        }
        using let reader = StreamReader(typeof(Interpreter).Assembly.GetManifestResourceStream("sandbox.js")!!)
        let now = clock.GetUtcNow().ToUnixTimeMilliseconds().ToString(CultureInfo.InvariantCulture)
        let mode = if pac { "true" } else { "false" }
        let setup = Marshal.StringToCoTaskMemUTF8(reader.ReadToEnd() + "($now, $mode);")
        defer Marshal.FreeCoTaskMem(setup)
        let script = Marshal.StringToCoTaskMemUTF8("(async () => {\n\"use strict\";\n$body\n})()")
        defer Marshal.FreeCoTaskMem(script)
        var handle = GCHandle.Alloc(this)
        defer handle.Free()
        let heap = if pac { 16u * 1024u * 1024u } else { 64u * 1024u * 1024u }
        let stack = if pac { 256u * 1024u } else { 1024u * 1024u }
        let poll = nint(&Interpreter.Interrupt)
        let send = nint(&Interpreter.Request)
        let engine = Native.Open(heap, stack, if pac { 0 } else { 1 }, GCHandle.ToIntPtr(handle), poll, send)
        if engine == nint(0) {
            throw InvalidOperationException("QuickJS initialization failed.")
        }
        defer Native.Close(engine)

        started = clock.GetTimestamp()
        var status = Native.Start(engine, setup, script)
        while status == 1 || status == 0 {
            if Elapsed() >= limit {
                return Evaluation(false, "InternalError: interrupted", Elapsed())
            }
            if status == 1 {
                status = Native.Step(engine)
            } else {
                // Only a pending root with an empty microtask queue can suspend the clock.
                active = Elapsed()
                status = WaitForHost(engine)
            }
        }
        let bytes = Native.Text(engine, out let byteLength)
        let text = Encoding.UTF8.GetString(bytes, int32(byteLength))
        if status == 2 && Elapsed() >= limit {
            return Evaluation(false, "InternalError: interrupted", Elapsed())
        }
        if status == -1 && text == "RangeError: Maximum call stack size exceeded" {
            return Evaluation(false, "InternalError: stack overflow ($text)", Elapsed())
        }
        return Evaluation(status == 2, text, Elapsed())
    }

    private func WaitForHost(engine nint) int32 {
        let request = requests.Dequeue()
        let ownerId = Environment.CurrentManagedThreadId
        var reject = 0
        var payload = ""
        try {
            payload = Task.Run[string](() -> {
                if Environment.CurrentManagedThreadId == ownerId {
                    throw InvalidOperationException("Host ran on interpreter thread.")
                }
                return dispatch(request.Name, request.Json)
            }).GetAwaiter().GetResult()
        } catch (ex Exception) {
            reject = 1
            payload = ex.Message
        }
        started = clock.GetTimestamp()
        let utf8 = Marshal.StringToCoTaskMemUTF8(payload)
        defer Marshal.FreeCoTaskMem(utf8)
        return Native.Reply(engine, reject, utf8)
    }
}
