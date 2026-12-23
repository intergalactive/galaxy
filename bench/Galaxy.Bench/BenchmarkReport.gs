package Galaxy.Bench

import System
import System.Collections.Generic
import System.IO
import System.Linq
import System.Text
import System.Text.Json

public data class RunOptions(
    Commit string,
    Rid string,
    Form string,
    RunnerLabel string,
    Warmup int32,
    N int32
) {
    internal func Validate() {
        ArgumentException.ThrowIfNullOrWhiteSpace(Commit, "commit")
        ArgumentException.ThrowIfNullOrWhiteSpace(Rid, "rid")
        ArgumentException.ThrowIfNullOrWhiteSpace(RunnerLabel, "runnerLabel")
        if Form != "aot" && Form != "r2r" && Form != "jit" {
            throw ArgumentException("form must be aot, r2r or jit.")
        }
        if Warmup < 0 || N < 1 {
            throw ArgumentException("warmup must be non-negative and n must be positive.")
        }
    }
}

internal data class SamplePercentiles(P50 float64, P95 float64) {
    shared {
        internal func FromSorted(samples []float64) SamplePercentiles {
            let n = samples.Length
            let low = samples[(n - 1) / 2]
            let high = samples[n / 2]
            let sum = low + high
            let median = float64.IsFinite(sum) ? sum / 2.0 : low + (high - low) / 2.0
            return SamplePercentiles(median, samples[int32(Math.Ceiling(n * 0.95)) - 1])
        }
    }
}

public class BenchmarkReport {
    private let options RunOptions
    private let trials []Trial
    private let hotPath Dictionary[string, []float64]?
    private let startup []?StartupTrial

    internal init(options RunOptions, trials []Trial, hotPath Dictionary[string, []float64]?, startup []?StartupTrial = nil) {
        this.options = options
        this.trials = trials
        this.hotPath = hotPath
        this.startup = startup
    }

    public func ToJson() string {
        using let stream = MemoryStream()
        using let writer = Utf8JsonWriter(stream, JsonWriterOptions{Indented: true})
        writer.WriteStartObject()
        writer.WriteNumber("schemaVersion", 1)
        writer.WriteString("commit", options.Commit)
        writer.WriteString("rid", options.Rid)
        writer.WriteString("form", options.Form)
        writer.WriteString("runnerLabel", options.RunnerLabel)
        writer.WriteNumber("warmup", options.Warmup)
        writer.WriteNumber("n", options.N)
        if startup != nil {
            writer.WriteString("startupWorkload", "sdk-stdio")
        }

        writer.WriteStartObject("metrics")
        if let sdk = startup {
            WriteMetric(writer, "startup.cold_to_connect", "ms", sdk.Select(t -> t.ConnectMs).ToArray())
            WriteMetric(writer, "startup.time_to_first_response", "ms", sdk.Select(t -> t.FirstResponseMs).ToArray())
        } else {
            WriteMetric(writer, "startup.cold_to_connect", "ms", trials.Select(t -> t.StartupMs).ToArray())
        }
        if trials.Length != 0 {
            WriteFixtureMetrics(writer)
        }
        writer.WriteEndObject()

        if let cases = hotPath {
            writer.WriteStartObject("hotPath")
            for item in cases {
                WriteMetric(writer, item.Key, item.Key == DiffWorkload.AllocatedId ? "bytes" : "ms", item.Value)
            }
            writer.WriteEndObject()
        }
        writer.WriteEndObject()
        writer.Flush()
        return Encoding.UTF8.GetString(stream.ToArray())
    }

    private func WriteFixtureMetrics(writer Utf8JsonWriter) {
        WriteMetric(writer, "recovery.crash_to_first_response", "ms", trials.Select(t -> t.RecoveryMs).ToArray())
        WriteMetric(writer, "transport.per_frame_overhead.stdio", "ms", trials.Select(t -> t.FrameMs).ToArray())
        for transport in []string{"socket", "inprocess"} {
            writer.WriteStartObject("transport.per_frame_overhead.$transport")
            writer.WriteString("status", "unavailable")
            writer.WriteString("enablingPhase", "P22")
            writer.WriteString("reason", "The $transport transport is not implemented yet.")
            writer.WriteEndObject()
        }
        WriteMetric(writer, "memory.rss_idle", "bytes", trials.Select(t -> float64(t.IdleBytes)).ToArray())
        WriteMetric(writer, "memory.rss_load", "bytes", trials.Select(t -> float64(t.LoadBytes)).ToArray())
        WriteMetric(writer, "threads.worker_count", "count", trials.Select(t -> float64(t.Threads)).ToArray())
        WriteMetric(writer, "shutdown.latency", "ms", trials.Select(t -> t.ShutdownMs).ToArray())
    }

    private func WriteMetric(writer Utf8JsonWriter, name string, unit string, samples []float64) {
        let sorted = samples.OrderBy(x -> x).ToArray()
        let percentiles = SamplePercentiles.FromSorted(sorted)
        let median = percentiles.P50
        writer.WriteStartObject(name)
        writer.WriteString("status", "ok")
        writer.WriteString("unit", unit)
        writer.WriteNumber("median", median)
        if (name == HotPathSuite.RedactionId || name == HotPathSuite.SharedPrefixId) && median > 0 {
            writer.WriteNumber("medianMiBPerSecond", 1000.0 / median)
        }
        writer.WriteNumber("p95", percentiles.P95)
        writer.WriteNumber("min", sorted[0])
        writer.WriteStartArray("samples")
        for sample in samples {
            writer.WriteNumberValue(sample)
        }
        writer.WriteEndArray()
        writer.WriteEndObject()
    }
}
