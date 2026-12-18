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
    public func InvokedClosure() {
        let slots = Array.Empty[StringSlot]()
        let _ = Assert.Throws[ArgumentException](() -> InterfaceStrings.Format("S01-001", slots))
    }

    @Fact
    public func UninvokedClosure() {
        let callback Func[string] = () -> InterfaceStrings.Format("S18-019")
        GC.KeepAlive(callback)
    }

    @Fact
    public func BranchFixture() {
        GC.KeepAlive(nil)
        Assert.NotEmpty(InterfaceStrings.Format("S18-019"))
    }

    @Fact
    public func NestedFinallyCompletes() {
        try {
            try {
                GC.KeepAlive(nil)
            } finally {
                GC.KeepAlive(nil)
            }
        } finally {
            Assert.NotEmpty(InterfaceStrings.Format("S18-019"))
        }
        Assert.NotEmpty(InterfaceStrings.Format("S01-001", []StringSlot{StringSlot("port", "80")}))
    }

    @Fact
    public func ThrowingFinallyBlocksTarget() {
        try {
            GC.KeepAlive(nil)
        } finally {
            throw InvalidOperationException()
        }
        Assert.NotEmpty(InterfaceStrings.Format("S18-019"))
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
