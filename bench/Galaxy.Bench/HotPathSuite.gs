package Galaxy.Bench

import Galaxy.Base.Redaction
import System
import System.Collections.Generic
import System.Diagnostics
import System.Text

public class HotPathSuite : IDisposable {
    shared {
        internal const RedactionId string = "redaction_1mib_100"
        internal const SharedPrefixId string = "redaction_1mib_shared_prefix_1024"
        private let Allowed HashSet[string] = HashSet[string](StringComparer.Ordinal){
            RedactionId, SharedPrefixId,
            "steady_state_turn", "request_build", "event_log_read", "session_event_log_load",
            "resume_hydrate", "resume_orphan_scan", DiffWorkload.Id, ImageStageWorkload.Id,
            SizeRecoveryWorkload.Id, "hook_start_retained_projection", ToolResultOwnershipWorkload.Id
        }
    }

    private let cases Dictionary[string, Action] = Dictionary[string, Action](StringComparer.Ordinal)
    private var measureDiffDetails bool
    private var requestBuild RequestBuildWorkload?
    private var sizeRecovery SizeRecoveryWorkload?
    private var measureImageStageDetails bool
    private var measureToolResultOwnership bool

    public func Register(id string, benchmark Action) {
        if !HotPathSuite.Allowed.Contains(id) {
            throw ArgumentException("Unknown hot-path ID '$id'.", "id")
        }
        cases.Add(id, benchmark)
    }

    public func RegisterRedaction() {
        let filter = RedactionFilter(TimeProvider.System)
        let input = StringBuilder()
        for i in 0 ... 100 {
            let value = "bench-value-${i:D3}-end"
            let _ = filter.Register(value)
            let _ = input.AppendLine("info: processed $value")
        }

        let size = 1024 * 1024
        while input.Length < size {
            let _ = input.Append("info: finished rendering project metadata; no changes detected.\n")
        }
        let text = input.ToString(0, size)
        // Keep compilation and input generation outside the measured action.
        let _ = filter.Redact("")
        Register(HotPathSuite.RedactionId, () -> {
            let safe = filter.Redact(text)
            if safe.Length != size - 100 * ("bench-value-000-end".Length - RedactionFilter.Marker.Length) {
                throw InvalidOperationException("Unexpected redaction benchmark output.")
            }
        })
        RegisterSharedPrefix()
    }

    internal func RegisterDiff() {
        let workload = DiffWorkload()
        Register(DiffWorkload.Id, workload.Run)
        measureDiffDetails = true
    }

    internal func RegisterRequestBuild() {
        let workload = RequestBuildWorkload()
        Register(RequestBuildWorkload.Id, workload.Run)
        requestBuild = workload
    }

    internal func RegisterSizeRecovery() {
        let workload = SizeRecoveryWorkload()
        Register(SizeRecoveryWorkload.Id, workload.Run)
        sizeRecovery = workload
    }

    internal func RegisterImageStage() {
        let workload = ImageStageWorkload()
        Register(ImageStageWorkload.Id, workload.Run)
        measureImageStageDetails = true
    }

    internal func RegisterToolResultOwnership() {
        let workload = ToolResultOwnershipWorkload()
        Register(ToolResultOwnershipWorkload.Id, workload.Run)
        measureToolResultOwnership = true
    }

    public func Dispose() {
        requestBuild?.Dispose()
        sizeRecovery?.Dispose()
    }

    private func RegisterSharedPrefix() {
        let filter = RedactionFilter(TimeProvider.System)
        let prefix = String('x', 200)
        let values = List[string]()
        for i in 0 ... 1024 {
            values.Add("$prefix-${i:D4}-end")
        }
        if !filter.AddClientValues(values) {
            throw InvalidOperationException("Shared-prefix benchmark failed to register its inputs.")
        }
        // Every offset is a long near miss. A bucket of full string
        // comparisons would check all 1,024 registrations at every offset.
        let text = String('x', 1024 * 1024)
        let _ = filter.Redact("")
        Register(HotPathSuite.SharedPrefixId, () -> {
            if filter.Redact(text) != text {
                throw InvalidOperationException("A shared-prefix near miss was masked.")
            }
        })
    }

    internal func Measure(options RunOptions) Dictionary[string, []float64] {
        let results = Dictionary[string, []float64]()
        for item in cases {
            let benchmark = item.Value
            for i in 0 ... options.Warmup {
                benchmark()
            }
            let samples = [options.N]float64
            let allocationId = if measureDiffDetails && item.Key == DiffWorkload.Id { DiffWorkload.AllocatedId }
                else if requestBuild != nil && item.Key == RequestBuildWorkload.Id { RequestBuildWorkload.AllocatedId }
                else if sizeRecovery != nil && item.Key == SizeRecoveryWorkload.Id { SizeRecoveryWorkload.AllocatedId }
                else if measureImageStageDetails && item.Key == ImageStageWorkload.Id { ImageStageWorkload.AllocatedId }
                else if measureToolResultOwnership && item.Key == ToolResultOwnershipWorkload.Id { ToolResultOwnershipWorkload.AllocatedId }
                else { nil }
            let allocated = allocationId != nil ? [options.N]float64 : nil
            for i in 0 ... options.N {
                let bytes = allocated != nil ? GC.GetAllocatedBytesForCurrentThread() : 0L
                let start = Stopwatch.GetTimestamp()
                benchmark()
                samples[i] = Stopwatch.GetElapsedTime(start).TotalMilliseconds
                if let memory = allocated {
                    memory[i] = float64(GC.GetAllocatedBytesForCurrentThread() - bytes)
                }
            }
            results.Add(item.Key, samples)
            if let memory = allocated {
                results.Add(allocationId!!, memory)
            }
        }
        if measureDiffDetails {
            results.Add(DiffWorkload.ColdId, DiffWorkload.MeasureCold(options))
        }
        if requestBuild != nil {
            results.Add(RequestBuildWorkload.ColdId, DiffWorkload.MeasureCold(options, RequestBuildWorkload.WorkerCommand))
        }
        if sizeRecovery != nil {
            results.Add(SizeRecoveryWorkload.ColdId, DiffWorkload.MeasureCold(options, SizeRecoveryWorkload.WorkerCommand))
        }
        if measureImageStageDetails {
            results.Add(ImageStageWorkload.ColdId, DiffWorkload.MeasureCold(options, ImageStageWorkload.WorkerCommand))
        }
        if measureToolResultOwnership {
            results.Add(ToolResultOwnershipWorkload.ColdId,
                DiffWorkload.MeasureCold(options, ToolResultOwnershipWorkload.WorkerCommand))
        }
        return results
    }
}
