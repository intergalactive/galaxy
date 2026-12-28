package Galaxy.Base.Tests

import Galaxy.Runtime.Core.Providers
import System
import Xunit

public sealed class UploadRecoveryTests {
    @Theory
    @InlineData(true)
    @InlineData(false)
    public func EmptyStagesDoNotConsumeAnAttemptAndOmissionsAccumulate(hasBinary bool) {
        let state = SizeRecoveryState(RequestHistoryShape())
        let original = if hasBinary { 300 } else { 200 }
        let candidate Func[RequestHistoryShape, SizeRecoveryCandidate] = shape -> {
            let removed = if hasBinary && shape.OmitBinaryCount == int32.MaxValue { 1 } else { 0 }
            return SizeRecoveryCandidate(original - 100 * removed - (if shape.StripReasoning { 100 } else { 0 }),
                if hasBinary { 1 } else { 0 }, removed)
        }
        let next = RequestSizeRecovery.Upload(1, state, original, candidate)!!
        let reasoning = if hasBinary {
            Assert.Equal(1, next.Reduction!!.RemovedBinaries)
            Assert.False(next.Reduction!!.State.Shape.StripReasoning)
            RequestSizeRecovery.Upload(2, next.Reduction!!.State, original - 100, candidate)!!
        } else { next }
        let shape = reasoning.Reduction!!.State.Shape
        Assert.True(shape.StripReasoning)
        Assert.Equal(if hasBinary { int32.MaxValue } else { 0 }, shape.OmitBinaryCount)
        Assert.Equal(0, reasoning.Reduction!!.RemovedBinaries)
        Assert.Null(RequestSizeRecovery.Upload(3, reasoning.Reduction!!.State, 100, candidate))
    }
}
