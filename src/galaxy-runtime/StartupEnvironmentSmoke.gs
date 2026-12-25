package Galaxy.Runtime.Host

import Galaxy.Runtime.Core
import System
import System.Runtime.InteropServices

internal shared class StartupEnvironmentSmoke {
    private const Canary string = "GALAXY_STARTUP_CACHE_CANARY"
    private const Inherited string = "inherited"
    private const Mutated string = "mutated-after-host-start"

    @DllImport("libc", EntryPoint: "getenv", CharSet: CharSet.Ansi, ExactSpelling: true)
    private func GetEnv(name string) nint;

    @DllImport("libc", EntryPoint: "setenv", CharSet: CharSet.Ansi, ExactSpelling: true)
    private func SetEnv(name string, value string, overwrite int32) int32;

    internal func WarmCache() { Environment.SetEnvironmentVariable("GALAXY_STARTUP_CACHE_WARM_CONTROL", "1") }

    internal func Run(process ProcessScope, serverId uint32) {
        if !OperatingSystem.IsLinux() || Marshal.PtrToStringUTF8(GetEnv(Canary)) != Inherited {
            Console.Error.WriteLine("Post-host startup canary did not inherit the expected native value.")
            return
        }
        if SetEnv(Canary, Mutated, 1) != 0 || Marshal.PtrToStringUTF8(GetEnv(Canary)) != Mutated {
            Console.Error.WriteLine("Post-host startup canary could not mutate the native value.")
            return
        }
        let managed = Environment.GetEnvironmentVariable(Canary)
        if managed == Inherited {
            Console.Error.WriteLine("Post-host managed environment cache was warm.")
            return
        }
        if managed != Mutated {
            Console.Error.WriteLine("Post-host startup canary could not read the mutated value.")
            return
        }
        Console.Error.WriteLine("Post-host managed environment cache was cold.")
        try {
            if StandaloneRuntimeProbe.RunContainedProcessAsync(process, serverId).GetAwaiter().GetResult() == 0 {
                Console.Error.WriteLine("Startup supervisor completed the contained launch.")
            }
        } catch (error Exception) {
            Console.Error.WriteLine("Startup supervisor launch failed: ${error.Message}")
        }
    }
}
