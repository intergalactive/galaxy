package Galaxy.Runtime.Core.Providers

import Galaxy.Base.Network
import Galaxy.Runtime.Core
import System
import System.Collections.Generic
import System.Text.Json
import System.Threading
import System.Threading.Tasks

internal sealed class AnthropicChunks(response ProviderHttpResponse, reducer AnthropicStreamReducer)
    : IAsyncEnumerable[StreamingChunk] {
    internal var Error WireError?
    internal var DoneReceived bool
    internal var EndedAtFrameBoundary bool
    private var opened bool

    public func GetAsyncEnumerator(cancellationToken CancellationToken = default(CancellationToken)) IAsyncEnumerator[StreamingChunk] {
        if opened { throw InvalidOperationException("The provider stream has already been opened.") }
        opened = true
        return Enumerator(this, response, reducer, cancellationToken)
    }

    private sealed class Enumerator(owner AnthropicChunks, response ProviderHttpResponse,
                                    reducer AnthropicStreamReducer, token CancellationToken) : IAsyncEnumerator[StreamingChunk] {
        private let parser SseParser = SseParser()
        private let bytes []uint8 = [8192]uint8
        private var frames IReadOnlyList[SseEvent] = Array.Empty[SseEvent]()
        private var chunks IReadOnlyList[StreamingChunk] = Array.Empty[StreamingChunk]()
        private var frameIndex int32
        private var chunkIndex int32
        private var overflow SseLimitException?
        private var done bool
        public prop Current StreamingChunk -> chunks[chunkIndex - 1]

        public async func MoveNextAsync() ValueTask[bool] {
            while !done {
                token.ThrowIfCancellationRequested()
                if chunkIndex < chunks.Count {
                    chunkIndex++
                    return true
                }
                if reducer.IsStopped { return Finish() }
                if frameIndex < frames.Count {
                    let frame = frames[frameIndex]
                    frameIndex++
                    if frame.Kind == SseEventKind.ApiError { return Finish(frame.Data) }
                    if frame.Kind == SseEventKind.Done || frame.Name == "message_stop" { owner.DoneReceived = true }
                    chunks = Reduce(frame)
                    chunkIndex = 0
                    continue
                }
                if overflow != nil { throw overflow }
                if parser.IsStopped { return Finish() }
                if response.Headers.TryGetValue("content-type", out let type) &&
                    ResponseMetadata.IsBufferedCompletion(response.Status, type[0]) {
                    let _ = await response.ReadErrorBodyAsync(token).ConfigureAwait(false)
                    return Finish()
                }
                let count = await response.ReadAsync(bytes.AsMemory(), token).ConfigureAwait(false)
                if count == 0 {
                    owner.EndedAtFrameBoundary = !parser.HasPendingFrame
                    return Finish(parser.EndInput()?.Data)
                }
                LoadFrames(count)
            }
            return false
        }

        private func Reduce(frame SseEvent) IReadOnlyList[StreamingChunk] {
            try { return reducer.Push(frame) }
            catch (error Exception) when (AnthropicChunks.IsInvalidProviderStreamData(error)) {
                throw InvalidProviderStreamException()
            }
        }

        private func LoadFrames(count int32) {
            frameIndex = 0
            try { frames = parser.Push(bytes.AsSpan(0, count)) }
            catch (error SseLimitException) {
                frames = error.CompletedFrames
                overflow = error
            }
        }

        private func Finish(data string? = nil) bool {
            done = true
            if data != nil { owner.Error = WireError(response.Status, response.Headers, data, midStream: true) }
            return false
        }

        public func DisposeAsync() ValueTask {
            parser.Dispose()
            return ValueTask.CompletedTask
        }
    }

    shared {
        internal func IsInvalidProviderStreamData(error Exception) bool ->
            error is not MissingToolCallIdException && (error is JsonException || error is InvalidOperationException ||
                error is FormatException || error is KeyNotFoundException)
    }
}

internal sealed class InvalidProviderStreamException : Exception("Anthropic stream returned an invalid event.") {}
