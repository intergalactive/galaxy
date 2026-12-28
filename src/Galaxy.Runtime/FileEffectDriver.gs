package Galaxy.Runtime

import Galaxy.Base.IO
import Galaxy.Base.Strings
import IWorkspaceFiles = Galaxy.Runtime.Core.IWorkspaceFiles
import WorkspaceEntryKind = Galaxy.Runtime.Core.WorkspaceEntryKind
import Galaxy.Runtime.Tools
import System
import System.Collections.Generic
import System.IO
import System.Text
import System.Threading
import System.Threading.Tasks

internal class FileEffectFailure(id string, kind ToolResultType = ToolResultType.Failure)
    : IOException(InterfaceStrings.Format(id)) {
    internal let Kind ToolResultType = kind
}

internal data class FileEffectPlan(Changes IReadOnlyList[FileTextChange], SuccessText string)

internal sealed class FileEffectDriver(paths IFileEffectPaths, permissions SessionToolInvoker, clock TimeProvider,
                                      onLockContended Action? = nil) {
    internal async func ReadAsync(toolName string?, path string, token CancellationToken) Task[FileEffectText?] {
        token.ThrowIfCancellationRequested()
        using let io = FileEffectIo(clock)
        let resolved = await paths.ResolveAsync(toolName, path, io, token).ConfigureAwait(false)
        let result = await ReadTextAsync(resolved.Target.Files, resolved.Path, io, token, int32.MaxValue)
            .ConfigureAwait(false)
        if result == nil && resolved.NeedsExistenceCheck { throw FileEffectFailure(StringKeys.S08_170) }
        return result
    }

    internal async func WriteAsync(call ToolCall, path string, intention string,
        plan Func[FileEffectText?, FileEffectPlan], token CancellationToken,
        recordEdit Action[ToolFileEdit]? = nil, rewindPostimage Action[string]? = nil,
        canOfferSessionApproval bool = false) Task[ToolExecutionEnvelope] {
        let started = clock.GetTimestamp()
        try {
            token.ThrowIfCancellationRequested()
            using let resolverIo = FileEffectIo(clock)
            let resolved = await paths.ResolveAsync(call.Input.Name, path, resolverIo, token).ConfigureAwait(false)
            using let lease = FileEffectLocks.Reserve(resolved.Target.LockDomain, resolved.LockPath)
            using let io = FileEffectIo(clock, lease)
            await io.RunAsync(cancellation -> lease.EnterAsync(cancellation, onLockContended), token).ConfigureAwait(false)
            let original = await ReadTextAsync(resolved.Target.Files, resolved.Path, io, token).ConfigureAwait(false)
            if original == nil && resolved.NeedsExistenceCheck { throw FileEffectFailure(StringKeys.S08_170) }
            let planned = plan(original)
            let proposed = await PlanBytesAsync(resolved, original, planned, io, token).ConfigureAwait(false)
            token.ThrowIfCancellationRequested()
            if original != nil && original.HasBytes(proposed) {
                return ToolResultShaping.Shape(call, ToolBackendResult(int64(clock.GetElapsedTime(started).TotalMilliseconds),
                    ToolResult(planned.SuccessText, ToolResultType.Success)))
            }
            let edited = FileEffectText(proposed)
            let diff = UnifiedDiff.Create(resolved.DiffPath, original?.Text, edited.Text)
            let patch = diff.Patch ?? throw FileEffectFailure(StringKeys.S08_171)
            if patch.Length == 0 { throw FileEffectFailure(StringKeys.S08_175) }
            let after = ToolFileSnapshot(resolved.Path, edited.Text)
            let before = if original == nil { nil } else { ToolFileSnapshot(resolved.Path, original.Text) }
            let fact = ToolFileEdit(before, after)
            let preview = ToolFileEdit(if original != nil && original.InvalidSpans.Count == 0 { before } else { nil },
                if edited.InvalidSpans.Count == 0 { after } else { nil })
            let request = WritePermissionRequest(resolved.Path, patch, intention, canOfferSessionApproval,
                call.Id, preview.After?.Content, []ToolFileEdit{preview})
            token.ThrowIfCancellationRequested()
            if let denied = permissions.Denial(call, request) { return denied }
            let result = await CommitAsync(resolved, original != nil, proposed, patch, planned.SuccessText, fact,
                recordEdit, rewindPostimage, started, io, token).ConfigureAwait(false)
            return ToolResultShaping.Shape(call, result)
        } catch (failure FileEffectFailure) {
            return Failure(call, started, failure.Message, failure.Kind)
        } catch (IOException) {
            return Failure(call, started, InterfaceStrings.Format(StringKeys.S08_174), ToolResultType.Failure)
        } catch (UnauthorizedAccessException) {
            return Failure(call, started, InterfaceStrings.Format(StringKeys.S08_174), ToolResultType.Failure)
        }
    }

    private func Failure(call ToolCall, started int64, text string, kind ToolResultType) ToolExecutionEnvelope ->
        ToolExecutionEnvelope(int64(clock.GetElapsedTime(started).TotalMilliseconds), call,
            ToolResult(text, kind, SessionLog: text, Error: text))

    private async func CommitAsync(resolved ResolvedFileEffectPath, overwrite bool, bytes []uint8, patch string,
        successText string, fact ToolFileEdit, recordEdit Action[ToolFileEdit]?, rewindPostimage Action[string]?,
        started int64, io FileEffectIo, token CancellationToken) Task[ToolBackendResult] {
        let publication = FileEffectPublication()
        await io.RunAsync(cancellation -> WriteBytesAsync(resolved, overwrite, bytes, publication,
            () -> {
                recordEdit?.Invoke(fact)
                rewindPostimage?.Invoke(resolved.Path)
            }, cancellation), token, publication).ConfigureAwait(false)
        return ToolBackendResult(int64(clock.GetElapsedTime(started).TotalMilliseconds),
            ToolResult(successText, ToolResultType.Success, SessionLog: patch), []ToolFileEdit{fact})
    }

    private async func PlanBytesAsync(path ResolvedFileEffectPath, original FileEffectText?, plan FileEffectPlan,
                                    io FileEffectIo, token CancellationToken) Task[[]uint8] {
        if original != nil {
            return original.Apply(plan.Changes, FileEffectEndings.Detect(original.Text, path.WindowsLineEndings))
        }
        let empty = FileEffectText(Array.Empty[uint8]())
        let bytes = empty.Apply(plan.Changes, "")
        if Array.IndexOf(bytes, uint8(0)) >= 0 { return bytes }
        let root = await FindAttributeRootAsync(path, io, token).ConfigureAwait(false)
        var ending string? = nil
        for var index = root; index >= 0; index-- {
            let source = path.Attributes[index]
            let attributes = await ReadTextAsync(path.Target.Files, source.Path, io, token).ConfigureAwait(false)
            if attributes != nil { ending = FileEffectEndings.ApplyAttributes(attributes.Text, source.RelativePath, ending) }
        }
        ending ??= if path.WindowsLineEndings { "\r\n" } else { "" }
        return if ending.Length == 0 { bytes } else { empty.Apply(plan.Changes, ending) }
    }

    private async func FindAttributeRootAsync(path ResolvedFileEffectPath, io FileEffectIo,
                                              token CancellationToken) Task[int32] {
        for i in 0 ... path.Attributes.Count {
            if let marker = path.Attributes[i].GitMarker {
                let stat = await io.RunAsync(cancellation -> path.Target.Files.StatAsync(marker, cancellation).AsTask(),
                    token).ConfigureAwait(false)
                if stat != nil && (stat.Kind == WorkspaceEntryKind.Directory || stat.Kind == WorkspaceEntryKind.File) {
                    return i
                }
            } else { return path.Attributes.Count - 1 }
        }
        return -1
    }

    private async func ReadTextAsync(files IWorkspaceFiles, path string, io FileEffectIo,
                                    token CancellationToken, maxBytes int32 = UnifiedDiff.MAX_DIFF_SIZE_BYTES) Task[FileEffectText?] {
        let (exists, bytes) = await io.RunAsync(cancellation -> ReadBytesAsync(files, path, maxBytes, cancellation), token)
            .ConfigureAwait(false)
        return if exists { FileEffectText(bytes) } else { nil }
    }

    private async func ReadBytesAsync(files IWorkspaceFiles, path string, maxBytes int32,
                                     token CancellationToken) Task[(bool, []uint8)] {
        let stream = await OpenReadIfPresentAsync(files, path, token).ConfigureAwait(false)
        if stream == nil { return (false, Array.Empty[uint8]()) }
        await using let input = stream
        using let output = MemoryStream()
        let buffer = GC.AllocateUninitializedArray[uint8](65536)
        while true {
            let limit = int32(Math.Min(buffer.Length, int64(maxBytes) + 1L - output.Length))
            let count = await input.ReadAsync(buffer.AsMemory(0, limit), token).ConfigureAwait(false)
            if count == 0 { break }
            if count > maxBytes - output.Length { throw FileEffectFailure(StringKeys.S08_171) }
            output.Write(buffer, 0, count)
        }
        return (true, output.ToArray())
    }

    private async func OpenReadIfPresentAsync(files IWorkspaceFiles, path string, token CancellationToken) Task[Stream?] {
        try { return await files.OpenReadAsync(path, token).ConfigureAwait(false) }
        catch (FileNotFoundException) { return nil }
        catch (DirectoryNotFoundException) { return nil }
    }

    private async func WriteBytesAsync(path ResolvedFileEffectPath, overwrite bool, bytes []uint8,
        publication FileEffectPublication, committed Action, token CancellationToken) Task[bool] {
        if path.StagingPath.Length == 0 { throw FileEffectFailure(StringKeys.S08_174) }
        let files = path.Target.Files
        var owned = false
        try {
            let output = await files.OpenWriteAsync(path.StagingPath, false, token).ConfigureAwait(false)
            owned = true
            await FillStageAsync(output, bytes, token).ConfigureAwait(false)
            publication.Begin(token)
            await files.RenameAsync(path.StagingPath, path.Path, overwrite, CancellationToken.None).ConfigureAwait(false)
            owned = false
            committed()
            return true
        } finally {
            if owned { await DeleteStageAsync(files, path.StagingPath).ConfigureAwait(false) }
        }
    }

    private async func FillStageAsync(output Stream, bytes []uint8, token CancellationToken) Task {
        await using let stream = output
        await stream.WriteAsync(bytes.AsMemory(), token).ConfigureAwait(false)
        await stream.FlushAsync(token).ConfigureAwait(false)
    }

    private async func DeleteStageAsync(files IWorkspaceFiles, stage string) Task {
        try { await files.DeleteAsync(stage, CancellationToken.None).ConfigureAwait(false) }
        catch (IOException) {}
        catch (UnauthorizedAccessException) {}
    }
}

internal sealed class FileEffectPublication {
    private var state int32
    private var deadlineOrCaller CancellationToken

    internal func Watch(token CancellationToken) { deadlineOrCaller = token }

    internal func TryCancel() bool -> Interlocked.CompareExchange(ref state, -1, 0) != 1

    internal func Begin(token CancellationToken) {
        token.ThrowIfCancellationRequested()
        deadlineOrCaller.ThrowIfCancellationRequested()
        if Interlocked.CompareExchange(ref state, 1, 0) != 0 { throw OperationCanceledException() }
    }
}

internal sealed class FileEffectIo(clock TimeProvider, lease FileEffectLease? = nil) : IDisposable {
    private var pending Task?
    private var providerCancellation CancellationTokenSource?

    internal async func RunAsync[T](operation Func[CancellationToken, Task[T]], token CancellationToken,
                                     publication FileEffectPublication? = nil) Task[T] {
        token.ThrowIfCancellationRequested()
        FinishPending()
        using let deadline = CancellationTokenSource(TimeSpan.FromSeconds(30), clock)
        using let waiter = CancellationTokenSource.CreateLinkedTokenSource(token, deadline.Token)
        publication?.Watch(waiter.Token)
        let provider = CancellationTokenSource()
        providerCancellation = provider
        // Local open and stat can block before the provider returns a task.
        let cancellation = provider.Token
        let work = Task.Run[T](() -> operation(cancellation), cancellation)
        pending = work
        try {
            return await work.WaitAsync(waiter.Token).ConfigureAwait(false)
        } catch (OperationCanceledException) when waiter.IsCancellationRequested {
            // Provider callbacks are not on the clock or caller's cancellation path.
            if publication == nil || publication.TryCancel() {
                pending = Task.WhenAll(work, provider.CancelAsync())
            } else if token.IsCancellationRequested && !deadline.IsCancellationRequested {
                return await AwaitPublicationAsync(work, deadline.Token).ConfigureAwait(false)
            }

            if deadline.IsCancellationRequested {
                throw FileEffectFailure(StringKeys.S08_173, ToolResultType.Timeout)
            }
            rethrow
        }
    }

    private async func AwaitPublicationAsync[T](work Task[T], timeout CancellationToken) Task[T] {
        try { return await work.WaitAsync(timeout).ConfigureAwait(false) }
        catch (OperationCanceledException) when timeout.IsCancellationRequested {
            throw FileEffectFailure(StringKeys.S08_173, ToolResultType.Timeout)
        }
    }

    public func Dispose() { FinishPending() }

    private func FinishPending() {
        let provider = providerCancellation
        providerCancellation = nil
        if let work = pending {
            pending = nil
            if work.IsCompleted {
                let _ = work.Exception
                provider?.Dispose()
            }
            else {
                lease?.Transfer()
                work.ConfigureAwait(false).GetAwaiter().OnCompleted(() -> {
                    let _ = work.Exception
                    try { provider?.Dispose() }
                    finally { lease?.Release() }
                })
            }
        }
    }
}

internal shared class FileEffectLocks {
    private let Registry Dictionary[(string, string), FileEffectLockEntry] =
        Dictionary[(string, string), FileEffectLockEntry]()

    internal func Reserve(domain string, path string) FileEffectLease {
        let key = (domain, path)
        lock Registry {
            if !Registry.TryGetValue(key, out var entry) {
                entry = FileEffectLockEntry()
                Registry.Add(key, entry)
            }
            entry.Users++
            return FileEffectLease(entry, () -> Drop(key, entry))
        }
    }

    private func Drop(key (string, string), entry FileEffectLockEntry) {
        lock Registry {
            entry.Users--
            if entry.Users == 0 {
                let _ = Registry.Remove(key)
                entry.Mutex.Dispose()
            }
        }
    }
}

internal sealed class FileEffectLockEntry {
    internal let Mutex SemaphoreSlim = SemaphoreSlim(1, 1)
    internal var Users int32
}

internal sealed class FileEffectLease(entry FileEffectLockEntry, drop Action) : IDisposable {
    private var acquired bool
    private var transferred bool

    internal async func EnterAsync(token CancellationToken, onContended Action?) Task[bool] {
        let wait = entry.Mutex.WaitAsync(token)
        if !wait.IsCompleted { onContended?.Invoke() }
        await wait.ConfigureAwait(false)
        acquired = true
        return true
    }

    internal func Transfer() { transferred = true }

    internal func Release() {
        if acquired { let _ = entry.Mutex.Release() }
        drop()
    }

    public func Dispose() {
        if !transferred { Release() }
    }
}
