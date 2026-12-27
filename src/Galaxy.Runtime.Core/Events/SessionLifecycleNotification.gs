package Galaxy.Runtime.Core.Events

import System
import System.Buffers
import System.Globalization
import System.Text.Json

internal shared class SessionLifecycleNotification {
    internal const Method string = "session.lifecycle"

    internal func Encode(route LiveSession, type string, modifiedTime string) ReadOnlyMemory[uint8] {
        let buffer = ArrayBufferWriter[uint8]()
        using let writer = Utf8JsonWriter(buffer)
        writer.WriteStartObject()
        writer.WriteString("jsonrpc", "2.0")
        writer.WriteString("method", Method)
        writer.WriteStartObject("params")
        writer.WriteString("type", type)
        writer.WriteString("sessionId", route.Key.Id)
        writer.WriteStartObject("metadata")
        writer.WriteString("startTime", FormatTime(route.Identity.StartedAt))
        writer.WriteString("modifiedTime", modifiedTime)
        // Lifecycle delivery must not contend with the state writer that records events.
        if let summary = route.Identity.Metadata.Summary ?? route.Identity.Name { writer.WriteString("summary", summary) }
        writer.WriteEndObject()
        writer.WriteEndObject()
        writer.WriteEndObject()
        writer.Flush()
        return buffer.WrittenMemory
    }

    internal func FormatTime(value DateTimeOffset) string -> value.UtcDateTime.ToString("O", CultureInfo.InvariantCulture)
}
