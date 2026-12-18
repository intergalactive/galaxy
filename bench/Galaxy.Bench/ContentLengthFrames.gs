package Galaxy.Bench

import System
import System.Globalization
import System.IO
import System.Text
import System.Threading
import System.Threading.Tasks

internal shared class ContentLengthFrames {
    private const MaxHeaderBytes int32 = 4096
    private const MaxBodyBytes int32 = 1048576
    private let utf8 UTF8Encoding = UTF8Encoding(false, true)

    internal async func WriteAsync(output Stream, text string, ct CancellationToken) Task {
        let body = utf8.GetBytes(text)
        if body.Length > MaxBodyBytes {
            throw InvalidDataException("Benchmark frame exceeds body limit.")
        }
        let header = Encoding.ASCII.GetBytes("Content-Length: ${body.Length.ToString(CultureInfo.InvariantCulture)}\r\n\r\n")
        await output.WriteAsync(ReadOnlyMemory[uint8](header), ct)
        await output.WriteAsync(ReadOnlyMemory[uint8](body), ct)
        await output.FlushAsync(ct)
    }

    internal async func ReadAsync(input Stream, ct CancellationToken) Task[string] {
        let header = [MaxHeaderBytes]uint8
        for i in 0 ... MaxHeaderBytes {
            let n = await input.ReadAsync(Memory[uint8](header, i, 1), ct)
            if n == 0 {
                throw EndOfStreamException("Target closed stdout before a complete benchmark frame header.")
            }
            if i >= 3 && header[i - 3] == 13 && header[i - 2] == 10 && header[i - 1] == 13 && header[i] == 10 {
                let length = ParseLength(Encoding.ASCII.GetString(header, 0, i - 3))
                let body = [length]uint8
                await input.ReadExactlyAsync(Memory[uint8](body), ct)
                return utf8.GetString(body)
            }
        }
        throw InvalidDataException("Benchmark frame exceeds header limit.")
    }

    private func ParseLength(header string) int32 {
        var length = -1
        for field in header.Split("\r\n", StringSplitOptions.None) {
            let separator = field.IndexOf(':')
            if separator <= 0 {
                throw InvalidDataException("Malformed benchmark frame header.")
            }
            if field.Substring(0, separator).Equals("Content-Length", StringComparison.OrdinalIgnoreCase) {
                if length >= 0 ||
                   !int32.TryParse(field.Substring(separator + 1).Trim(), NumberStyles.None, CultureInfo.InvariantCulture, out length) ||
                   length > MaxBodyBytes {
                    throw InvalidDataException("Invalid or duplicate benchmark Content-Length.")
                }
            }
        }
        if length < 0 {
            throw InvalidDataException("Missing benchmark Content-Length.")
        }
        return length
    }
}
