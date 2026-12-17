package Galaxy.Bench

import System
import System.Collections.Generic
import System.Diagnostics

public class HotPathSuite {
    shared {
        private let Allowed HashSet[string] = HashSet[string](StringComparer.Ordinal){
            "steady_state_turn", "request_build", "event_log_read", "session_event_log_load",
            "resume_hydrate", "resume_orphan_scan", "diff", "image_stage",
            "oversized_request_recovery", "hook_start_retained_projection", "post_tool_use_result_ownership"
        }
    }

    private let cases Dictionary[string, Action] = Dictionary[string, Action](StringComparer.Ordinal)

    public func Register(id string, benchmark Action) {
        if !HotPathSuite.Allowed.Contains(id) {
            throw ArgumentException("Unknown hot-path ID '$id' (00 §7.1).", "id")
        }
        cases.Add(id, benchmark)
    }

    internal func Measure(options RunOptions) Dictionary[string, []float64] {
        let results = Dictionary[string, []float64]()
        for item in cases {
            let benchmark = item.Value
            for i in 0 ... options.Warmup {
                benchmark()
            }
            let samples = [options.N]float64
            for i in 0 ... options.N {
                let start = Stopwatch.GetTimestamp()
                benchmark()
                samples[i] = Stopwatch.GetElapsedTime(start).TotalMilliseconds
            }
            results.Add(item.Key, samples)
        }
        return results
    }
}
