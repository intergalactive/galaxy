package Galaxy.Framing.Compatibility.Tests

import Galaxy.Base.Protocol
import System.Reflection
import System.Runtime.Versioning
import Xunit

public class CodecTargetTests {
    @Fact
    public func SuiteLoadsTheIntendedTargetAssembly() {
        let hostTarget = typeof(CodecTargetTests).Assembly.GetCustomAttribute[TargetFrameworkAttribute]().FrameworkName
        let codecTarget = typeof(NdjsonCodec).Assembly.GetCustomAttribute[TargetFrameworkAttribute]().FrameworkName
        Assert.Equal(hostTarget == ".NETCoreApp,Version=v11.0" ?
            ".NETStandard,Version=v2.0" : ".NETCoreApp,Version=v8.0", codecTarget)
    }
}
