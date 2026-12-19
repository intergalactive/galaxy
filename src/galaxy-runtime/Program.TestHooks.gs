package Galaxy.Runtime.Host

import Galaxy.Base.Time
import System
import System.Globalization
import System.Threading.Tasks

async func Main(args []string) Task[int32] {
    if args.Length == 1 {
        if args[0] == "--test-wrapper-fault=framing" { return WrapperTestHooks.Report(true) }
        if args[0] == "--test-wrapper-fault=log-level" { return WrapperTestHooks.Report(false) }
    }
    return await WrapperCommand.RunAsync(args, Console.Out).ConfigureAwait(false)
}

internal shared class WrapperTestHooks {
    internal func Report(framing bool) int32 {
        using let clockScope = RuntimeClock.CreateForProcess()
        var observed = ""
        if clockScope.IsHooked {
            // Check after subscribing so an early advance cannot be missed.
            let clock = (clockScope.Clock as ManualTimeProvider)!!
            let deadline = DateTimeOffset.UnixEpoch.AddSeconds(1).UtcTicks
            let ready = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
            using let subscription = clock.SubscribeAdvance(ticks -> {
                if ticks >= deadline { let _ = ready.TrySetResult() }
            })
            if clock.GetUtcNow().UtcTicks < deadline {
                ready.Task.GetAwaiter().GetResult()
            }
            observed = " at virtual second " + clock.GetUtcNow().ToUnixTimeSeconds().ToString(CultureInfo.InvariantCulture)
        }
        let diagnostic = if framing { WrapperArguments.InvalidFraming("injected\\framing" + observed) }
            else { WrapperArguments.InvalidLogLevel("injected\nlog-level" + observed) }
        return diagnostic.ReportToProcess()
    }
}
