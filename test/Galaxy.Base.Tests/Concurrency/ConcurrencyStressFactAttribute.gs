package Galaxy.Base.Tests.Concurrency

import System
import Xunit

public class ConcurrencyStressFactAttribute : FactAttribute {
    public init() {
        if Environment.GetEnvironmentVariable("GALAXY_CONCURRENCY_STRESS") != "1" {
            Skip = "Set GALAXY_CONCURRENCY_STRESS=1 to run this stress case."
        }
    }
}
