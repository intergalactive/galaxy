package Galaxy.Base.Patterns

import System
import System.Diagnostics
import System.Runtime.CompilerServices
import System.Runtime.InteropServices
import System.Threading
import System.Threading.Tasks

public enum EcmaRegexError { None, InvalidFlags, InvalidPattern, ResourceLimit }
public enum EcmaMatchOutcome { Match, NoMatch, BudgetExceeded, Cancelled, ResourceLimit }

public sealed class EcmaRegex {
    private let bytecode []uint8

    private init(bytecode []uint8) {
        this.bytecode = bytecode
    }

    shared {
        // The bits are the pinned engine's libregexp flag ABI.
        public func TryCompile(pattern string, flags string, caseSensitive bool,
                               out regex EcmaRegex?, out error EcmaRegexError, out message string) bool {
            ArgumentNullException.ThrowIfNull(pattern)
            ArgumentNullException.ThrowIfNull(flags)
            regex = nil
            var bits = 0
            for flag in flags {
                let bit = switch flag {
                    case 'g': 1
                    case 'i': 2
                    case 'm': 4
                    case 's': 8
                    case 'u': 16
                    case 'y': 32
                    case 'd': 64
                    case 'v': 256
                    default: 0
                }
                if bit == 0 || (bits & bit) != 0 {
                    error = EcmaRegexError.InvalidFlags
                    message = "Invalid ECMAScript regular expression flags."
                    return false
                }
                bits |= bit
            }
            if (bits & (16 | 256)) == (16 | 256) {
                error = EcmaRegexError.InvalidFlags
                message = "Invalid ECMAScript regular expression flags."
                return false
            }
            if !caseSensitive { bits |= 2 }

            let status = Compile(pattern, pattern.Length, bits, out let data, out let length)
            if status != 0 {
                error = if status == 1 { EcmaRegexError.InvalidPattern } else { EcmaRegexError.ResourceLimit }
                message = if error == EcmaRegexError.InvalidPattern {
                    "Invalid ECMAScript regular expression pattern."
                } else { "ECMAScript regular expression exceeds compilation limits." }
                return false
            }
            try {
                let compiled = GC.AllocateUninitializedArray[uint8](length)
                Marshal.Copy(data, compiled, 0, length)
                regex = EcmaRegex(compiled)
            } finally {
                Free(data)
            }
            error = EcmaRegexError.None
            message = string.Empty
            return true
        }

        @DllImport("galaxy_ecma_regex", EntryPoint: "galaxy_regex_compile", CharSet: CharSet.Unicode,
                   CallingConvention: CallingConvention.Cdecl, ExactSpelling: true)
        private func Compile(pattern string, length int32, flags int32, out data nint, out size int32) int32;

        @DllImport("galaxy_ecma_regex", EntryPoint: "galaxy_regex_free",
                   CallingConvention: CallingConvention.Cdecl, ExactSpelling: true)
        private func Free(data nint);

    }

    // This is a stateless test on each input. A sticky expression starts at index zero;
    // global and indices flags do not change the result of a single boolean test.
    // The i flag or caseSensitive=false enables case folding.
    public async func MatchAsync(input string, budget TimeSpan,
                                 cancellationToken CancellationToken = default(CancellationToken)) Task[EcmaMatchOutcome] {
        ArgumentNullException.ThrowIfNull(input)
        if budget > TimeSpan.FromMilliseconds(4294967294L) {
            throw ArgumentOutOfRangeException(nameof(budget))
        }
        let work = MatchWork(Stopwatch.GetTimestamp(), budget, cancellationToken)
        let before = work.StopReason()
        if before != EcmaMatchOutcome.NoMatch { return before }

        let completion = TaskCompletionSource[EcmaMatchOutcome](TaskCreationOptions.RunContinuationsAsynchronously)
        using let cancel = cancellationToken.UnsafeRegister((_ object?) -> {
            let _ = completion.TrySetResult(EcmaMatchOutcome.Cancelled)
        }, nil)
        // A single native opcode can overrun before the next poll. The
        // deadline and worker compete to complete the same caller-owned task.
        let remaining = budget - Stopwatch.GetElapsedTime(work.Started)
        let due = TimeSpan.FromMilliseconds(Math.Max(0, Math.Ceiling(remaining.TotalMilliseconds)))
        using let timer = Timer((_ object?) -> {
            let status = if cancellationToken.IsCancellationRequested {
                EcmaMatchOutcome.Cancelled
            } else { EcmaMatchOutcome.BudgetExceeded }
            let _ = completion.TrySetResult(status)
        }, nil, due, Timeout.InfiniteTimeSpan)
        let queued = ThreadPool.UnsafeQueueUserWorkItem((_ object?) -> {
            try {
                let _ = completion.TrySetResult(work.Run(bytecode, input))
            } catch (error Exception) {
                let _ = completion.TrySetException(error)
            }
        }, nil)
        if !queued {
            throw InvalidOperationException("Could not queue the ECMAScript regular expression match.")
        }
        return await completion.Task.ConfigureAwait(false)
    }

}

internal unsafe class MatchWork(started int64, budget TimeSpan, cancellationToken CancellationToken) {
    shared {
        @DllImport("galaxy_ecma_regex", EntryPoint: "galaxy_regex_match", CharSet: CharSet.Unicode,
                   CallingConvention: CallingConvention.Cdecl, ExactSpelling: true)
        private func Match(bytecode []uint8, input string, length int32, poll nint, state nint) int32;

        @UnmanagedCallersOnly(CallConvs: []Type{typeof(CallConvCdecl)})
        private func Poll(state nint) int32 {
            if GCHandle.FromIntPtr(state).Target is MatchWork work {
                return if work.StopReason() == EcmaMatchOutcome.NoMatch { 0 } else { 1 }
            }
            return 1
        }
    }

    internal prop Started int64 -> started

    internal func StopReason() EcmaMatchOutcome {
        if cancellationToken.IsCancellationRequested { return EcmaMatchOutcome.Cancelled }
        return if Stopwatch.GetElapsedTime(started) >= budget {
            EcmaMatchOutcome.BudgetExceeded
        } else { EcmaMatchOutcome.NoMatch }
    }

    internal func Run(bytecode []uint8, input string) EcmaMatchOutcome {
        let before = StopReason()
        if before != EcmaMatchOutcome.NoMatch { return before }

        var state = GCHandle.Alloc(this)
        try {
            let status = Match(bytecode, input, input.Length, nint(&Poll), GCHandle.ToIntPtr(state))
            let after = StopReason()
            if after != EcmaMatchOutcome.NoMatch { return after }
            return switch status {
                case 1: EcmaMatchOutcome.Match
                case 0: EcmaMatchOutcome.NoMatch
                case -1: EcmaMatchOutcome.ResourceLimit
                case -2: EcmaMatchOutcome.BudgetExceeded
                default: throw InvalidOperationException("The ECMAScript engine rejected compiled bytecode.")
            }
        } finally {
            state.Free()
        }
    }
}
