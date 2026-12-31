package Galaxy.Runtime.Core

import System
import System.Collections.Generic
import System.Threading.Tasks

internal sealed class HostStderrDestination(dispatcher StderrDispatcher, owner StderrLogSink?,
                                            admission LateStderrAdmission, dropped Action) {
    private let gate object = Object()
    private let pending List[LateStderrRecord] = List[LateStderrRecord]()
    private var closing bool = false
    private var retired bool = false

    internal prop Owner StderrLogSink? -> owner

    internal func BeginClose() {
        lock gate { closing = true }
    }

    internal func TryOfferFenced(line string, normal StderrLogSink?) bool {
        lock gate {
            if !closing && normal != nil {
                if normal.TryOffer(line) { return true }
                if Object.ReferenceEquals(normal, owner) { return false }
            }
            guard let record = admission.TryAdd(line) else { return false }
            if !closing || retired { Dispatch(record) }
            else { pending.Add(record) }
            return true
        }
    }

    internal func Retire() Task {
        lock gate {
            // Close normal admission first. The same FIFO finishes all accepted normal writes
            // before starting any of these records, which don't count toward the owner's drain.
            let draining = owner?.StopAsync() ?? Task.CompletedTask
            retired = true
            for record in pending { Dispatch(record) }
            pending.Clear()
            return draining
        }
    }

    private func Dispatch(record LateStderrRecord) {
        if !dispatcher.TryOfferLate(record, dropped) { record.Discard() }
    }
}

internal sealed class LateStderrRecord(admission LateStderrAdmission, chars int32) {
    internal prop Chars int32 -> chars
    internal func Take() string? -> admission.Take(this)
    internal func Discard() {
        if Take() != nil { admission.Drop() }
    }
}

internal sealed class LateStderrAdmission(dropped Action) {
    private let gate object = Object()
    private let pending Dictionary[LateStderrRecord, string] = Dictionary[LateStderrRecord, string]()
    private var chars int32 = 0
    private var stopped bool = false

    internal func TryAdd(line string) LateStderrRecord? {
        lock gate {
            if stopped || pending.Count >= 64 || line.Length > StderrDispatcher.DiagnosticReserveChars - chars {
                return nil
            }
            let record = LateStderrRecord(this, line.Length)
            pending.Add(record, line)
            chars += line.Length
            return record
        }
    }

    internal func Take(record LateStderrRecord) string? {
        lock gate {
            if !pending.Remove(record, out let line) { return nil }
            chars -= record.Chars
            return line
        }
    }

    internal func Stop() {
        var discarded int32
        lock gate {
            stopped = true
            discarded = pending.Count
            pending.Clear()
            chars = 0
        }
        for var i = 0; i < discarded; i++ { dropped() }
    }

    internal func Drop() -> dropped()
}
