package Galaxy.Framing.Compatibility.Tests

import Galaxy.Base.Protocol
import System.Reflection
import System.Runtime.Versioning
import Xunit

public class CodecTargetTests {
    @Fact
    public func SharedCodecSuiteUsesTheNetStandardAsset() {
        let target = typeof(ContentLengthCodec).Assembly.GetCustomAttribute[TargetFrameworkAttribute]()
        Assert.Equal(".NETStandard,Version=v2.0", target.FrameworkName)
    }
}
