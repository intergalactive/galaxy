package Galaxy.Runtime.Core

import System
import System.Collections.Generic
import System.IO
import System.Text
import System.Threading
import System.Threading.Tasks

internal sealed class ProviderCredentialCommand(execution ExecutionRouter, secrets RuntimeSecrets, clock TimeProvider) {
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
        let process = await execution.Bind(ExecutionPlacement.Host).SpawnAsync(spawn, token).ConfigureAwait(false)
        try {
            process.StandardInput.Dispose()
            let output = ReadKeyAsync(process.StandardOutput, token)
            let diagnostics = process.StandardError.CopyToAsync(Stream.Null, token)
            let exit = process.WaitForExitAsync(token)
            await Task.WhenAll(output, diagnostics, exit).ConfigureAwait(false)
            if await exit.ConfigureAwait(false) != 0 { throw Failure() }
            return await output.ConfigureAwait(false)
        } finally {
            await process.DisposeAsync().ConfigureAwait(false)
        }
    }

    private async func ReadKeyAsync(stream Stream, token CancellationToken) Task[string] {
        let bytes = [8194]uint8
        let discard = [4096]uint8
        try {
            var length = 0
            while length < bytes.Length {
                let count = await stream.ReadAsync(bytes.AsMemory(length), token).ConfigureAwait(false)
                if count == 0 { break }
                length += count
            }
            if length == bytes.Length {
                // Drain oversize output without growing memory or blocking the child on a full pipe.
                if await stream.ReadAsync(discard.AsMemory(), token).ConfigureAwait(false) != 0 {
                    await stream.CopyToAsync(Stream.Null, token).ConfigureAwait(false)
                    throw Failure()
                }
            }
            if length != 0 && bytes[length - 1] == 10 {
                length -= 1
                if length != 0 && bytes[length - 1] == 13 { length -= 1 }
            }
            if length == 0 || length > 8192 { throw Failure() }
            for i in 0 ... length {
                if bytes[i] < 33 || bytes[i] > 126 { throw Failure() }
            }
            return Encoding.ASCII.GetString(bytes, 0, length)
        } finally {
            Array.Clear(bytes)
            Array.Clear(discard)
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
