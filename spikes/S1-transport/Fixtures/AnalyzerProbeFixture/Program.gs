package AnalyzerProbeFixture

import System
import System.Globalization
import System.Text.Json
import System.Text.RegularExpressions
import Xunit

public class SamplePayload {
    public prop Text string

    public init() {
        Text = "hello"
    }
}

public partial class RegexSourceGenProbe {
    shared {
        @GeneratedRegex("^ping-[0-9]+$")
        public partial func PingPattern() Regex;
    }
}

public class AnalyzerTriggers {
    // Triggers:
    // - CA1822 (member does not access instance data, can be marked static) if NetAnalyzers ran
    // - CA1305 (Specify IFormatProvider for int.ToString()) if NetAnalyzers ran
    // - xUnit2000 (constants should be first argument to Assert.Equal) if xunit.analyzers ran
    public func TriggerNetAndXunitDiagnostics(n int32) string {
        let s = n.ToString()
        Assert.Equal(s, "42")
        return s
    }

    // Triggers IL2026 / IL3050 if ILLink.RoslynAnalyzer ran at build time,
    // and fails IlcCompile / PublishTrimmed IL analysis under warnings-as-errors.
    public func TriggerReflectionJson() string {
        return JsonSerializer.Serialize(SamplePayload{})
    }
}

func Main(args[]string) int32 {
    let matched = RegexSourceGenProbe.PingPattern().IsMatch("ping-123")
    Console.WriteLine("SOURCE_GEN_REGEX_MATCH=$matched")
    if args.Length > 0 && args[0] == "trigger" {
        Console.WriteLine(AnalyzerTriggers().TriggerReflectionJson())
    }
    return 0
}
