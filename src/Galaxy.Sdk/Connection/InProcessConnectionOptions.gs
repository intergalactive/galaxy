package Galaxy.Sdk

import System.Collections.Generic
import System.IO
import System.Text.Json

// Options for an application that supplies the in-process host bridge.
public sealed class InProcessConnectionOptions {
    public prop ContainmentHelperPath string? { get; set; }

    public init(containmentHelperPath string? = nil) { ContainmentHelperPath = containmentHelperPath }

    public func EncodeHostArguments(argv IEnumerable[string]) []uint8 {
        using let bytes = MemoryStream()
        using let writer = Utf8JsonWriter(bytes)
        writer.WriteStartArray()
        for arg in argv { writer.WriteStringValue(arg) }
        if let path = ContainmentHelperPath { writer.WriteStringValue("--containment-helper=" + path) }
        writer.WriteEndArray()
        writer.Flush()
        return bytes.ToArray()
    }
}
