package SeamHost

import Galaxy.Contracts
import Galaxy.Runtime
import Galaxy.Runtime.Core
import Galaxy.Runtime.Core.Events
import Galaxy.Testing.Patterns
import System
import System.Collections.Generic
import System.Text.Json

func Main(args []string) int32 {
    if args.Length != 0 {
        if args.Length == 1 && args[0] == "--ecma-regex" {
            let rows = EcmaRegexCases.All()
            for row in rows {
                // Matches TestWatchdog.Timeout, which this trimmed fixture cannot reference.
                let result = row.RunAsync(TimeSpan.FromSeconds(30)).GetAwaiter().GetResult()
                if result != row.Expected {
                    Console.Error.WriteLine("${row.Name}: expected ${row.Expected}, got $result")
                    return 1
                }
                Console.WriteLine("${row.Name}: $result")
            }
            return 0
        }
        if args.Length == 1 && args[0] == "--router" {
            RouterProbe.RunAsync().GetAwaiter().GetResult()
            return 0
        }
        if args.Length == 1 && args[0] == "--dispatch" {
            DispatchProbe.Run()
            return 0
        }
        if args.Length == 1 && args[0] == "--feature-flags" {
            let registry = SeamRegistry()
            let fixture = FlagHook()
            registry.SessionConstruction.Register(fixture)
            registry.SessionControl.Register(fixture)
            registry.NativeSessionExecution.Register(fixture)
            registry.MethodInvocation.Register(fixture)
            registry.LifecycleProvider.Register(fixture)
            registry.Build()
            for flag in registry.MarkedFlags() {
                Console.WriteLine("${flag.Name}:${flag.Availability}:${string.Join(",", flag.Aliases)}")
            }
            return 0
        }
        if args.Length == 1 && args[0] == "--event-envelope" {
            let writer = EventEnvelopeWriter(TimeProvider.System)
            using let payload = JsonDocument.Parse("{\"large\":18446744073709551615}")
            let emitted = writer.Create("session.idle", payload.RootElement)
            let wire = JsonSerializer.SerializeToElement(emitted, SessionEventsJsonContext.Default.SessionEventEnvelope)
            let result = EventEnvelopeReader().Read(wire, 17)
            if writer.PrepareForPersistence(emitted) != nil || result.Envelope?.Ephemeral != true || result.ForwardCursor != 17 ||
               result.Envelope?.Data.GetRawText() != payload.RootElement.GetRawText() {
                return 1
            }

            Console.WriteLine("event envelope passed")
            return 0
        }
        return 2
    }
    let registry = RuntimeHost.Process.FeatureHooks
    for registration in registry.Registrations() {
        Console.WriteLine(registration)
    }
    return 0
}

internal class FlagHook : ISessionConstruction, ISessionControl, INativeSessionExecution, IMethodInvocation,
                          ILifecycleProvider, IFeatureFlagConsumer {
    public prop FeatureId string -> "flag-probe"
    public prop ConsumedFlags IEnumerable[string] -> []string{"galaxy_stable_mode_tools"}
}
