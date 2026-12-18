package Spike.S2.Json

import System
import System.Diagnostics.CodeAnalysis
import System.Text.Json

// Intentionally NOT registered on SpikeJsonContext so invoking un-contexted
// JsonSerializer.Serialize must fail at runtime when reflection JSON is disabled.
public class UnregisteredReflectionProbePayload {
    public prop Label string

    public init(label string) {
        Label = label
    }
}

public shared class ReflectionProbe {
    // Isolated negative probe verifying JsonSerializerIsReflectionEnabledByDefault=false
    // throws InvalidOperationException at runtime in both JIT and NativeAOT builds.
    @UnconditionalSuppressMessage(
        "Trimming",
        "IL2026",
        Justification = "Intentional negative runtime probe verifying reflection-based JsonSerializer.Serialize throws InvalidOperationException when JsonSerializerIsReflectionEnabledByDefault=false."
    )
    @UnconditionalSuppressMessage(
        "AOT",
        "IL3050",
        Justification = "Intentional negative runtime probe verifying reflection-based JsonSerializer.Serialize throws InvalidOperationException when JsonSerializerIsReflectionEnabledByDefault=false."
    )
    public func InvokeUncontextedSerialize() string {
        return JsonSerializer.Serialize(UnregisteredReflectionProbePayload("reflection-probe"))
    }
}
