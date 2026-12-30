package Galaxy.Runtime

import Galaxy.Base.IO
import Galaxy.Base.Strings
import Galaxy.Base.Tools
import Galaxy.Runtime.Core
import System
import System.Collections.Generic
import System.IO
import System.Text
import System.Threading
import System.Threading.Tasks

internal class FileEffectFailure(id string, timedOut bool = false)
    : IOException(InterfaceStrings.Format(id)) {
    internal let TimedOut bool = timedOut
}

// A tool-level failure whose text is already formatted and whose result error may differ from that text.
internal class FileToolFailure(message string, error string? = nil) : IOException(message) {
    internal let Error string? = error
}

// SuccessFor, when set, formats the success text from the written text after line-ending normalization.
internal data class FileEffectPlan(Changes IReadOnlyList[FileTextChange], SuccessText string,
    SuccessFor Func[string, string, string]? = nil)

internal sealed class FileEffectDriver[TCall, TEdit class, TResult class](paths IFileEffectPaths,
    invocation IFileEffectInvocation[TCall, TEdit, TResult], clock TimeProvider,
    onLockContended Action? = nil, onWriteWaitInterrupted Action? = nil) {
    internal async func ReadAsync(toolName string?, path string, token CancellationToken) Task[FileEffectText?] {
        token.ThrowIfCancellationRequested()
        using let io = FileEffectIo(clock)
        let resolved = await paths.ResolveAsync(toolName, path, io, token).ConfigureAwait(false)
        let result = await ReadTextAsync(resolved.Target.Files, resolved.Path, io, token, int32.MaxValue)
            .ConfigureAwait(false)
        if result == nil && resolved.NeedsExistenceCheck { throw FileEffectFailure(StringKeys.S08_170) }
        return result
    }

    internal async func WriteAsync(call TCall, path string, intention string,
        plan Func[FileEffectText?, FileEffectPlan], token CancellationToken,
        recordEdit Action[TEdit]? = nil, rewind IFileChangeCapture[IWorkspaceFiles]? = nil,
        canOfferSessionApproval bool = false, existing Func[WorkspaceEntryKind, Exception]? = nil) Task[TResult] {
        let started = clock.GetTimestamp()
        try {
            token.ThrowIfCancellationRequested()
            using let resolverIo = FileEffectIo(clock)
            let resolved = await paths.ResolveAsync(invocation.ToolName(call), path, resolverIo, token).ConfigureAwait(false)
            using let lease = FileEffectLocks.Reserve(resolved.Target.LockDomain, resolved.LockPath)
            using let io = FileEffectIo(clock, lease)
            await io.RunAsync(cancellation -> lease.EnterAsync(cancellation, onLockContended), token).ConfigureAwait(false)
            if existing != nil {
                // A path that must not exist is checked before the read, so a directory is named rather than unreadable.
                let stat = await io.RunAsync(cancellation -> resolved.Target.Files.StatAsync(resolved.Path, cancellation).AsTask(),
                    token).ConfigureAwait(false)
                if stat != nil { throw existing(stat.Kind) }
            }
            let original = await ReadTextAsync(resolved.Target.Files, resolved.Path, io, token).ConfigureAwait(false)
            if original == nil && resolved.NeedsExistenceCheck { throw FileEffectFailure(StringKeys.S08_170) }
            let planned = plan(original)
            let proposed = await PlanBytesAsync(resolved, original, planned, io, token).ConfigureAwait(false)
            token.ThrowIfCancellationRequested()
            if original != nil && original.HasBytes(proposed) {
                return invocation.Success(call, ElapsedMs(started), planned.SuccessText, nil, nil)
            }
            let edited = FileEffectText(proposed)
            let diff = UnifiedDiff.Create(resolved.DiffPath, original?.Text, edited.Text)
            let patch = diff.Patch ?? throw FileEffectFailure(StringKeys.S08_171)
            if patch.Length == 0 { throw FileEffectFailure(StringKeys.S08_175) }
            let previewBefore = if original != nil && original.InvalidSpans.Count == 0 { original.Text } else { nil }
            let previewAfter = if edited.InvalidSpans.Count == 0 { edited.Text } else { nil }
            let preview = invocation.CreateEdit(resolved.Path, previewBefore, previewAfter)
            token.ThrowIfCancellationRequested()
            if let denied = invocation.Denial(call, resolved.Path, patch, intention, canOfferSessionApproval,
                previewAfter, preview) { return denied }
            let fact = invocation.CreateEdit(resolved.Path, original?.Text, edited.Text)
            let boundary = FileEffectWriteBoundary(onWriteWaitInterrupted)
            let capture = await StageAsync(rewind, resolved, token).ConfigureAwait(false)
            let settle Func[Task, Task]? = if capture == nil { nil } else {
                work -> SettleAsync(capture, boundary, work, proposed)
            }
            try {
                await io.RunAsync(cancellation -> WriteBytesAsync(resolved, original != nil, proposed, boundary, cancellation),
                    token, boundary, settle).ConfigureAwait(false)
            } catch (Exception) when capture != nil && !boundary.Started {
                // Cancellation before the worker starts leaves nothing to settle; release is idempotent.
                capture?.ReleaseUnchanged()
                rethrow
            }
            recordEdit?.Invoke(fact)
            let text = planned.SuccessFor?.Invoke(edited.Text, patch) ?? planned.SuccessText
            return invocation.Success(call, ElapsedMs(started), text, patch, fact)
        } catch (failure FileToolFailure) {
            return invocation.Failure(call, ElapsedMs(started), failure.Message, false, failure.Error)
        } catch (failure FileEffectFailure) {
            return invocation.Failure(call, ElapsedMs(started), failure.Message, failure.TimedOut, nil)
        } catch (IOException) {
            return invocation.Failure(call, ElapsedMs(started), InterfaceStrings.Format(StringKeys.S08_174), false, nil)
        } catch (UnauthorizedAccessException) {
            return invocation.Failure(call, ElapsedMs(started), InterfaceStrings.Format(StringKeys.S08_174), false, nil)
        }
    }

    private func ElapsedMs(started int64) int64 -> int64(clock.GetElapsedTime(started).TotalMilliseconds)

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
            let attributes = await ReadTextAsync(path.Target.Files, source.Path, io, token, noFollow: true).ConfigureAwait(false)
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
                                    token CancellationToken, maxBytes int32 = UnifiedDiff.MAX_DIFF_SIZE_BYTES,
                                    noFollow bool = false) Task[FileEffectText?] {
        let (exists, bytes) = await io.RunAsync(cancellation -> ReadBytesAsync(files, path, maxBytes, noFollow, cancellation), token)
            .ConfigureAwait(false)
        return if exists { FileEffectText(bytes) } else { nil }
    }

    private async func ReadBytesAsync(files IWorkspaceFiles, path string, maxBytes int32, noFollow bool,
                                     token CancellationToken) Task[(bool, []uint8)] {
        let stream = await OpenReadIfPresentAsync(files, path, noFollow, token).ConfigureAwait(false)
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

    private async func OpenReadIfPresentAsync(files IWorkspaceFiles, path string, noFollow bool,
                                             token CancellationToken) Task[Stream?] {
        try {
            if noFollow {
                if let guarded = files as IWorkspaceNoFollowReads {
                    return await guarded.OpenRegularReadNoFollowAsync(path, token).ConfigureAwait(false)
                }
                return nil
            }
            return await files.OpenReadAsync(path, token).ConfigureAwait(false)
        }
        catch (FileNotFoundException) { return nil }
        catch (DirectoryNotFoundException) { return nil }
    }

    // Staging runs under the path mutex, after approval and before the write; its faults never change the result.
    private async func StageAsync(rewind IFileChangeCapture[IWorkspaceFiles]?, path ResolvedFileEffectPath,
                                  token CancellationToken) Task[IFileCaptureLease?] {
        if rewind == nil { return nil }
        try { return await rewind.StageAsync(path.Path, path.Target.Files, token).ConfigureAwait(false) }
        catch (Exception) { return nil }
    }

    // Runs once the write worker finishes, in time or late, while the path mutex is still held.
    private async func SettleAsync(capture IFileCaptureLease, boundary FileEffectWriteBoundary, work Task,
                                   bytes []uint8) Task {
        try {
            if !boundary.Started { capture.ReleaseUnchanged() }
            else if !work.IsCompletedSuccessfully { capture.Skip("writeFailed") }
            else { await capture.RecordVerifiedAsync(bytes).ConfigureAwait(false) }
        } catch (Exception) {
            capture.Skip("captureFailed")
        }
    }

    private async func WriteBytesAsync(path ResolvedFileEffectPath, overwrite bool, bytes []uint8,
        boundary FileEffectWriteBoundary, token CancellationToken) Task[bool] {
        boundary.Begin(token)
        await using let output = await path.Target.Files.OpenWriteAsync(path.Path, overwrite, CancellationToken.None)
            .ConfigureAwait(false)
        await output.WriteAsync(bytes.AsMemory(), CancellationToken.None).ConfigureAwait(false)
        await output.FlushAsync(CancellationToken.None).ConfigureAwait(false)
        return true
    }
}

internal sealed class FileEffectWriteBoundary(onWaitInterrupted Action?) {
    private var state int32
    private var deadlineOrCaller CancellationToken

    internal func Watch(token CancellationToken) { deadlineOrCaller = token }

    internal prop Started bool -> Volatile.Read(in state) == 1

    internal func TryCancel() bool -> Interlocked.CompareExchange(ref state, -1, 0) != 1
    internal func ObserveInterruptedWait() { onWaitInterrupted?.Invoke() }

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
                                     boundary FileEffectWriteBoundary? = nil, settle Func[Task, Task]? = nil) Task[T] {
        token.ThrowIfCancellationRequested()
        FinishPending()
        using let deadline = CancellationTokenSource(TimeSpan.FromSeconds(30), clock)
        using let waiter = CancellationTokenSource.CreateLinkedTokenSource(token, deadline.Token)
        boundary?.Watch(waiter.Token)
        let provider = CancellationTokenSource()
        providerCancellation = provider
        // Local open and stat can block before the provider returns a task.
        let cancellation = provider.Token
        let work = Task.Run[T](() -> operation(cancellation), cancellation)
        // Settlement extends the pending work, so a transferred lease outlives it.
        let observed = if settle == nil { work } else { SettleAfterAsync(work, settle) }
        pending = observed
        try {
            return await work.WaitAsync(waiter.Token).ConfigureAwait(false)
        } catch (OperationCanceledException) when waiter.IsCancellationRequested {
            // Provider callbacks are not on the clock or caller's cancellation path.
            if boundary != nil && !boundary.TryCancel() {
                return await AwaitStartedWriteAsync(work, deadline.Token, boundary).ConfigureAwait(false)
            }
            pending = Task.WhenAll(observed, provider.CancelAsync())
            if deadline.IsCancellationRequested {
                throw FileEffectFailure(StringKeys.S08_173, timedOut: true)
            }
            rethrow
        }
    }

    private async func SettleAfterAsync(work Task, settle Func[Task, Task]) Task {
        try { await work.ConfigureAwait(false) }
        catch (Exception) {}
        await settle(work).ConfigureAwait(false)
    }

    private async func AwaitStartedWriteAsync[T](work Task[T], deadline CancellationToken,
                                                 boundary FileEffectWriteBoundary) Task[T] {
        try {
            deadline.ThrowIfCancellationRequested()
            boundary.ObserveInterruptedWait()
            return await work.WaitAsync(deadline).ConfigureAwait(false)
        } catch (OperationCanceledException) when deadline.IsCancellationRequested {
            // Leave the worker pending so disposal transfers the lease to its settlement observer.
            throw FileEffectFailure(StringKeys.S08_176, timedOut: true)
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
