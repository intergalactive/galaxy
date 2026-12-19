package Galaxy.Runtime.Host

import System
import System.Threading.Tasks

async func Main(args []string) Task[int32] -> await WrapperCommand.RunAsync(args, Console.Out).ConfigureAwait(false)

