package Galaxy.Bench

import Galaxy.Runtime.Core
import System

internal sealed class ImageStageWorkload {
    shared {
        internal const Id string = "image_stage"
        internal const AllocatedId string = "image_stage.allocated_bytes"
        internal const ColdId string = "image_stage.cold_start"
        internal const WorkerCommand string = "image-stage-worker"
    }

    private let fixture []uint8 = [256 * 1024]uint8

    internal func Run() {
        let staged = AttachmentImageStage.Encode(fixture, "image/png")
        if staged.Payload.GetProperty("data").ValueKind != System.Text.Json.JsonValueKind.String {
            throw InvalidOperationException("Image benchmark did not stage an asset.")
        }
    }
}
