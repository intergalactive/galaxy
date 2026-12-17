package SeamHost

import Galaxy.Runtime
import System

func Main() {
    let registry = RuntimeHost.Process.FeatureHooks
    for registration in registry.Registrations() {
        Console.WriteLine(registration)
    }
}
