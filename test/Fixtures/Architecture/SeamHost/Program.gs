package SeamHost

import Galaxy.Runtime
import System

func Main() {
    let registry = FeatureRegistrationCatalog.CreateRegistry()
    for registration in registry.Registrations() {
        Console.WriteLine(registration)
    }
}
