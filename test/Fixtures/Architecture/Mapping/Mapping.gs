package Fixture

import Galaxy.Base.Strings
import Galaxy.Testing.Common
import System
import System.Threading.Tasks
import Xunit

public class Evidence {
    @Fact
    public func Guarded() {
        if Environment.ProcessorCount < 1 {
            throw InvalidOperationException()
        }
        Assert.NotEmpty(InterfaceStrings.Format("S18-019"))
    }

    @Fact
    public async func AfterAwait() Task {
        await Task.Yield()
        Assert.NotEmpty(InterfaceStrings.Format("S18-019"))
        let _ = Assert.Throws[ArgumentException](() -> InterfaceStrings.Format("S01-001"))
    }

    @Fact
    public func InClosure() {
        let slots = Array.Empty[StringSlot]()
        let _ = Assert.Throws[ArgumentException](() -> InterfaceStrings.Format("S01-001", slots))
    }

    @OsFact(TestOs.Windows, "Platform-specific coverage, not a static skip.")
    public func PlatformFact() {
        Assert.NotEmpty(InterfaceStrings.Format("S18-019"))
    }

    @OsTheory(TestOs.All, "Platform-specific coverage.")
    @InlineData(1)
    public func PlatformTheory(n int32) {
        Assert.True(InterfaceStrings.Format("S18-019").Length > n)
    }

    @Fact(DisplayName = "Skip is a separate named property", Skip = "Not implemented")
    public func Skipped() {
        Assert.NotEmpty(InterfaceStrings.Format("S18-019"))
    }

    @OsFact(TestOs.All, "All platforms.", Skip = "Explicitly disabled")
    public func SkippedOnAllPlatforms() {
        Assert.NotEmpty(InterfaceStrings.Format("S18-019"))
    }
}

internal class Hidden {
    @Fact
    public func Test() {
        Assert.NotEmpty(InterfaceStrings.Format("S18-019"))
    }

    public class Nested {
        @Fact
        public func Test() {
            Assert.NotEmpty(InterfaceStrings.Format("S18-019"))
        }
    }
}

public abstract class Incomplete {
    @Fact
    public func Test() {
        Assert.NotEmpty(InterfaceStrings.Format("S18-019"))
    }
}
