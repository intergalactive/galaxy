package Galaxy.Runtime.Host

import Galaxy.Base
import Galaxy.Base.Processes
import System
import System.IO
import System.Threading.Tasks

async func Main(args []string) Task[int32] {
    if args.Length == 2 && args[0] == ContainmentProbe.OwnerArgument {
        return await ContainmentProbe.RunOwnerAsync(args[1]).ConfigureAwait(false)
    }
    if args.Length == 2 && args[0] == ProcessContainment.SupervisorArgument {
        let pipe = args[1]
        if pipe == ProcessContainment.SupervisorVersionArgument {
            Console.Out.WriteLine("${ProcessContainment.SupervisorArgument} ${BuildIdentity.Version}")
            return 0
        }
        let name = if !OperatingSystem.IsWindows() && Path.IsPathFullyQualified(pipe) { Path.GetFileName(pipe) } else { pipe }
        if name.Length != 30 || !name.StartsWith("gx-pc-", StringComparison.Ordinal) { return 1 }
        for digit in name.AsSpan(6) {
            if !char.IsAsciiHexDigitUpper(digit) { return 1 }
        }
        return await ProcessContainment.RunSupervisorAsync(pipe).ConfigureAwait(false)
    }
    return WrapperCommand.Run(args, Console.Out)
}

