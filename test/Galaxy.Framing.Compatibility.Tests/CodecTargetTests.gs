package Galaxy.Framing.Compatibility.Tests

import Galaxy.Base.Protocol
import System
import System.Reflection
import System.Runtime.Versioning
import Xunit

public class CodecTargetTests {
    @Fact
    public func SuiteLoadsTheIntendedTargetAssembly() {
        let hostTarget = typeof(CodecTargetTests).Assembly.GetCustomAttribute[TargetFrameworkAttribute]().FrameworkName
        let codecTarget = typeof(NdjsonCodec).Assembly.GetCustomAttribute[TargetFrameworkAttribute]().FrameworkName
        let hostMajor = Environment.Version.Major
        Assert.Equal(".NETCoreApp,Version=v${hostMajor}.0", hostTarget)
        Assert.Equal(hostMajor == 11 ? ".NETStandard,Version=v2.0" : hostTarget, codecTarget)
    }
}
