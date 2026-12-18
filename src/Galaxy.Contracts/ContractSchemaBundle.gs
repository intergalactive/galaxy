package Galaxy.Contracts

import System
import System.IO

public shared class ContractSchemaBundle {
    public prop BundleDigest string -> ContractInfo.ContractDigest
    public prop ApiDigest string -> ContractInfo.ApiDigest
    public prop SessionEventsDigest string -> ContractInfo.SessionEventsDigest
    public prop LifecycleDiagnosticsDigest string -> ContractInfo.LifecycleDiagnosticsDigest

    public func GetBundleBytes() []uint8 -> Read("bundle.json")

    public func GetDocumentBytes(name string) []uint8 {
        return switch name {
            case "api" or "api.schema.json": Read("api.schema.json")
            case "sessionEvents" or "session-events" or "session-events.schema.json": Read("session-events.schema.json")
            case "lifecycleDiagnostics" or "lifecycle-diagnostics" or "lifecycle-diagnostics.schema.json": Read("lifecycle-diagnostics.schema.json")
            default: throw ArgumentException("Unknown contract document '$name'.", "name")
        }
    }

    private func Read(name string) []uint8 {
        using let stream = typeof(ContractSchemaBundle).Assembly.GetManifestResourceStream(name) ??
            throw System.InvalidOperationException("Missing contract resource '$name'.")
        using let bytes = MemoryStream()
        stream.CopyTo(bytes)
        return bytes.ToArray()
    }
}
