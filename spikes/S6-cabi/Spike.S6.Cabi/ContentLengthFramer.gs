package Galaxy.Spikes.S6.Cabi

import System
import System.Collections.Generic
import System.Globalization
import System.IO
import System.Text

internal class ContentLengthFramer {
    private const MaxHeaderBytes int32 = 65536
    private const MaxBodyBytes int32 = 16 * 1024 * 1024

    private var buffer []uint8 = [1024]uint8
    private var readOffset int32 = 0
    private var writeOffset int32 = 0
    private var expectedBodyLength int32 = -1

    public func Feed(chunk []uint8) List[[]uint8] {
        let frames = List[[]uint8]()
        if chunk.Length > 0 {
            Append(chunk)
        }

        for {
            if expectedBodyLength < 0 {
                let headerEnd = FindHeaderTerminator()
                if headerEnd < 0 {
                    if AvailableBytes > MaxHeaderBytes {
                        Reset()
                        throw InvalidDataException("Frame header exceeds maximum size.")
                    }
                    break
                }

                let headerLen = headerEnd - readOffset
                if headerLen > MaxHeaderBytes {
                    Reset()
                    throw InvalidDataException("Frame header exceeds maximum size.")
                }
                let headerText = Encoding.ASCII.GetString(buffer, readOffset, headerLen)
                readOffset = headerEnd + 4
                CompactIfNeeded()

                let parsedLength = ParseContentLength(headerText)
                expectedBodyLength = parsedLength
            }

            if AvailableBytes < expectedBodyLength {
                break
            }

            let bodyLen = expectedBodyLength
            let body = [bodyLen]uint8
            if bodyLen > 0 {
                Buffer.BlockCopy(buffer, readOffset, body, 0, bodyLen)
                readOffset += bodyLen
            }
            expectedBodyLength = -1
            CompactIfNeeded()
            frames.Add(body)
        }

        return frames
    }

    private prop AvailableBytes int32 -> writeOffset - readOffset

    private func Append(chunk []uint8) {
        let needed = writeOffset + chunk.Length
        if needed > buffer.Length {
            Compact()
            if writeOffset + chunk.Length > buffer.Length {
                var newCapacity = buffer.Length * 2
                let required = writeOffset + chunk.Length
                while newCapacity < required {
                    newCapacity *= 2
                }
                let next = [newCapacity]uint8
                if writeOffset > 0 {
                    Buffer.BlockCopy(buffer, 0, next, 0, writeOffset)
                }
                buffer = next
            }
        }
        Buffer.BlockCopy(chunk, 0, buffer, writeOffset, chunk.Length)
        writeOffset += chunk.Length
    }

    private func FindHeaderTerminator() int32 {
        let limit = writeOffset - 3
        var i = readOffset
        while i < limit {
            if buffer[i] == uint8(13) &&
               buffer[i + 1] == uint8(10) &&
               buffer[i + 2] == uint8(13) &&
               buffer[i + 3] == uint8(10) {
                return i
            }
            i += 1
        }
        return -1
    }

    private func ParseContentLength(headerBlock string) int32 {
        var found = false
        var contentLength int32 = -1
        let lines = headerBlock.Split("\r\n")
        for rawLine in lines {
            let line = rawLine.Trim()
            if line.Length == 0 {
                continue
            }
            let colonIdx = line.IndexOf(':')
            if colonIdx <= 0 {
                throw InvalidDataException("Malformed header line without colon.")
            }
            let name = line.Substring(0, colonIdx).Trim()
            if string.Equals(name, "Content-Length", StringComparison.OrdinalIgnoreCase) {
                let value = line.Substring(colonIdx + 1).Trim()
                if !int32.TryParse(value, NumberStyles.None, CultureInfo.InvariantCulture, out let parsed) {
                    throw InvalidDataException("Invalid Content-Length value.")
                }
                if parsed < 0 || parsed > MaxBodyBytes {
                    throw InvalidDataException("Content-Length out of allowed range.")
                }
                contentLength = parsed
                found = true
            }
        }

        if !found {
            throw InvalidDataException("Missing Content-Length header.")
        }
        return contentLength
    }

    private func CompactIfNeeded() {
        if readOffset == writeOffset {
            readOffset = 0
            writeOffset = 0
            return
        }
        if readOffset >= 4096 {
            Compact()
        }
    }

    private func Compact() {
        if readOffset == 0 {
            return
        }
        let remaining = writeOffset - readOffset
        if remaining > 0 {
            Buffer.BlockCopy(buffer, readOffset, buffer, 0, remaining)
        }
        readOffset = 0
        writeOffset = remaining
    }

    private func Reset() {
        readOffset = 0
        writeOffset = 0
        expectedBodyLength = -1
    }

    shared {
        public func FormatFrame(body []uint8) []uint8 {
            let headerText = "Content-Length: ${body.Length.ToString(CultureInfo.InvariantCulture)}\r\n\r\n"
            let header = Encoding.ASCII.GetBytes(headerText)
            let frame = [header.Length + body.Length]uint8
            Buffer.BlockCopy(header, 0, frame, 0, header.Length)
            if body.Length > 0 {
                Buffer.BlockCopy(body, 0, frame, header.Length, body.Length)
            }
            return frame
        }
    }
}
