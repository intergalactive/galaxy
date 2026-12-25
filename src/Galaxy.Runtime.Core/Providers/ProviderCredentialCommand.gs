package Galaxy.Runtime.Core

import System
import System.Collections.Generic
import System.IO
import System.Text
import System.Threading
import System.Threading.Tasks

internal sealed class ProviderCredentialCommand(execution ExecutionRouter, secrets RuntimeSecrets, clock TimeProvider) {
    private enum KeyReadState { Token, AfterCr, AfterLf }

    internal async func AcquireAsync(config ProviderConfiguration, target Uri, token CancellationToken) Task[AcquiredProviderCredential] {
        using let timeout = CancellationTokenSource(TimeSpan.FromSeconds(30), clock)
        using let deadline = CancellationTokenSource.CreateLinkedTokenSource(token, timeout.Token)
        try {
            let value = await RunAsync(config.ApiKeyCommand!!, deadline.Token).ConfigureAwait(false)
            deadline.Token.ThrowIfCancellationRequested()
            return config.AcceptCommandKey(target, value, secrets)
        } catch (error OperationCanceledException) {
            if token.IsCancellationRequested { throw OperationCanceledException(token) }
            if !timeout.IsCancellationRequested { throw OperationCanceledException(error.CancellationToken) }
            throw Failure()
        } catch (Exception) {
            if token.IsCancellationRequested { throw OperationCanceledException(token) }
            throw Failure()
        }
    }

    private async func RunAsync(executable string, token CancellationToken) Task[string] {
        if !Path.IsPathFullyQualified(executable) || Path.GetFileName(executable).Length == 0 { throw Failure() }
        let spawn = ExecutionSpawn([]string{executable}, Path.GetDirectoryName(executable)!!,
            Array.Empty[KeyValuePair[string, string]]())
        using let lifetime = CancellationTokenSource.CreateLinkedTokenSource(token)
        let process = await execution.Bind(ExecutionPlacement.Host).SpawnAsync(spawn, token).ConfigureAwait(false)
        var drain = Task.CompletedTask
        try {
            process.StandardInput.Dispose()
            let diagnostics = DrainDiagnosticsAsync(process, lifetime.Token)
            let exit = ObserveExitAsync(process, lifetime.Token)
            drain = Task.WhenAll(diagnostics, exit)
            let key = await ReadKeyAsync(process.StandardOutput, lifetime.Token).ConfigureAwait(false)
            await drain.ConfigureAwait(false)
            if await exit.ConfigureAwait(false) != 0 { throw Failure() }
            return key
        } finally {
            try {
                await lifetime.CancelAsync().ConfigureAwait(false)
            } finally {
                try { await process.DisposeAsync().ConfigureAwait(false) }
                finally { await ObserveDrainAsync(drain).ConfigureAwait(false) }
            }
        }
    }

    private async func DrainDiagnosticsAsync(process IExecutionProcess, token CancellationToken) Task ->
        await process.StandardError.CopyToAsync(Stream.Null, token).ConfigureAwait(false)

    private async func ObserveExitAsync(process IExecutionProcess, token CancellationToken) Task[int32] ->
        await process.WaitForExitAsync(token).ConfigureAwait(false)

    private async func ObserveDrainAsync(drain Task) Task {
        try { await drain.ConfigureAwait(false) }
        catch (Exception) { /* The command has already taken its success or failure path. */ }
    }

    private async func ReadKeyAsync(stream Stream, token CancellationToken) Task[string] {
        let maxTokenBytes = 8192
        // Keep one byte available for framing and EOF reads even when the token is full.
        let bytes = [maxTokenBytes + 1]uint8
        try {
            var length = 0
            var state = KeyReadState.Token
            for {
                let count = await stream.ReadAsync(bytes.AsMemory(length), token).ConfigureAwait(false)
                if count == 0 { break }
                let end = length + count
                for i in length ... end {
                    let value = bytes[i]
                    switch state {
                        case KeyReadState.Token: {
                            if value >= 0x21 && value <= 0x7E {
                                if length == maxTokenBytes { throw Failure() }
                                length += 1
                                continue
                            }
                            if length == 0 { throw Failure() }
                            state = switch value {
                                case 13: KeyReadState.AfterCr
                                case 10: KeyReadState.AfterLf
                                default: throw Failure()
                            }
                        }
                        case KeyReadState.AfterCr: {
                            if value != 10 { throw Failure() }
                            state = KeyReadState.AfterLf
                        }
                        case KeyReadState.AfterLf: throw Failure()
                    }
                }
            }
            if length == 0 || state == KeyReadState.AfterCr { throw Failure() }
            return Encoding.ASCII.GetString(bytes, 0, length)
        } finally {
            Array.Clear(bytes)
        }
    }

    shared {
        internal func Failure() ProviderHttpConfigurationException ->
            ProviderHttpConfigurationException("Provider apiKeyCommand failed.")
    }
}

internal sealed class AcquiredProviderCredential(header FetchHeader, generation int64, lease IDisposable) : IDisposable {
    internal let Header FetchHeader = header
    internal let Generation int64 = generation

    public func Dispose() -> lease.Dispose()
}
