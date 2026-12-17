package Galaxy.Conformance

import System
import System.ComponentModel
import System.Diagnostics
import System.IO
import System.Text
import System.Text.Json
import System.Threading
import System.Threading.Tasks

public interface IDriver {
    func SendAsync(step JsonElement, token CancellationToken) Task;
    // Undefined indicates clean EOF, not a JSON null.
    func ReadAsync(token CancellationToken) Task[JsonElement];
    func CloseInput();
}

// Test-only NDJSON until shared framing lands. This transport needs interactive
// stdin rather than the single byte buffer accepted by ChildProcessRunner.
public class DriverProcess : IDriver, IDisposable {
    private let child Process
    private let codec NdjsonCodec
    private let stderr Task
    private var disposed int32 = 0

    public init(path string) {
        let utf8 = UTF8Encoding(false, true)
        let start = ProcessStartInfo{
            FileName: path, UseShellExecute: false, CreateNoWindow: true,
            RedirectStandardInput: true, StandardInputEncoding: utf8,
            RedirectStandardOutput: true, StandardOutputEncoding: utf8,
            RedirectStandardError: true
        }
        start.ArgumentList.Add("--conformance-protocol")
        start.ArgumentList.Add("1")
        child = Process.Start(start)!!
        codec = NdjsonCodec(child.StandardOutput, child.StandardInput)
        stderr = child.StandardError.BaseStream.CopyToAsync(Stream.Null)
    }

    public func SendAsync(step JsonElement, token CancellationToken) Task {
        return codec.WriteAsync(writer -> step.WriteTo(writer), token)
    }

    public async func ReadAsync(token CancellationToken) Task[JsonElement] {
        let item = await codec.ReadAsync(token)
        if item.ValueKind != JsonValueKind.Undefined {
            return item
        }
        await child.WaitForExitAsync(token)
        await stderr.WaitAsync(token)
        if child.ExitCode != 0 {
            throw IOException("driver exited with code ${child.ExitCode}")
        }
        return JsonElement()
    }

    public func CloseInput() {
        child.StandardInput.Close()
    }

    public func Dispose() {
        if Interlocked.Exchange(ref disposed, 1) != 0 {
            return
        }
        // A driver can exit between HasExited and Kill. Keep the scenario's
        // diagnostic rather than reporting a teardown race as the failure.
        try {
            if !child.HasExited {
                child.Kill(true)
                let _ = child.WaitForExit(1000)
            }
        } catch (InvalidOperationException) {
        } catch (Win32Exception) {
        } finally {
            child.Dispose()
        }
    }
}
