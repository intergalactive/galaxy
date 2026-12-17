package InvalidOsAttributeFixture

import Galaxy.Testing.Common

public class InvalidOsAttributeTests {
    @OsFact(TestOs.Linux)
    public func MissingSkipReasonMustFailCompilation() {
    }
}
