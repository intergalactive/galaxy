package Galaxy.Bench

import Galaxy.Runtime.Core
import System
import System.Collections.Generic
import System.IO
import System.Text.Json
import System.Threading
import System.Threading.Tasks

internal sealed class ImageStageWorkload {
    shared {
        internal const Id string = "image_stage"
        internal const AllocatedId string = "image_stage.allocated_bytes"
        internal const ColdId string = "image_stage.cold_start"
        internal const WorkerCommand string = "image-stage-worker"
    }

    private let files ImageFiles = ImageFiles(Convert.FromBase64String(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGOQKLgAAAH8AVl9dcI/AAAAAElFTkSuQmCC"))
    private let attachments JsonElement = JsonElement.Parse("[{\"type\":\"file\",\"path\":\"fixture.png\",\"taggedFilesEntry\":\"* fixture.png\"}]")

    internal func Run() {
        var recorded = false
        let staged = AttachmentImageStage.PrepareAsync(attachments,
            path -> if path == "fixture.png" { files } else { nil }, asset -> {
                recorded = asset.Payload.GetProperty("data").ValueKind == JsonValueKind.String
                return Task.CompletedTask
            }, CancellationToken.None).GetAwaiter().GetResult()
        if !recorded || !staged.HasImage || !staged.Attachments[0].TryGetProperty("assetId", out _) {
            throw InvalidOperationException("Image benchmark did not stage an asset.")
        }
    }

    private sealed class ImageFiles(bytes []uint8) : IWorkspaceFiles {
        public func StatAsync(path string, token CancellationToken) ValueTask[WorkspaceStat?] ->
            ValueTask.FromResult[WorkspaceStat?](WorkspaceStat(WorkspaceEntryKind.File, bytes.LongLength, DateTimeOffset.UnixEpoch))
        public func OpenReadAsync(path string, token CancellationToken) ValueTask[Stream] ->
            ValueTask.FromResult[Stream](MemoryStream(bytes, false))
        public func OpenWriteAsync(path string, overwrite bool, token CancellationToken) ValueTask[Stream] { throw NotSupportedException() }
        public func ListAsync(path string, token CancellationToken) ValueTask[IReadOnlyList[string]] { throw NotSupportedException() }
        public func RenameAsync(source string, destination string, overwrite bool, token CancellationToken) ValueTask { throw NotSupportedException() }
        public func DeleteAsync(path string, token CancellationToken) ValueTask { throw NotSupportedException() }
        public func ReadLinkAsync(path string, token CancellationToken) ValueTask[string?] { throw NotSupportedException() }
        public func RealPathAsync(path string, token CancellationToken) ValueTask[string] { throw NotSupportedException() }
        public func ProbeChangeAsync(path string, token CancellationToken) ValueTask[string?] { throw NotSupportedException() }
    }
}
