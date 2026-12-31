package Galaxy.Sdk

import Galaxy.Contracts
import System
import System.Collections.Generic
import System.Globalization
import System.Text.Json
import System.Text.RegularExpressions

// Exact-match filter for ListSessionsAsync. WorkingDirectory is sent as cwd.
public sealed class SessionListOptions {
    public prop WorkingDirectory string?
    public prop GitRoot string?
    public prop Repository string?
    public prop Branch string?
}

public sealed class SessionMetadata {
    public prop SessionId string { get; }
    public prop StartTime DateTimeOffset { get; }
    public prop ModifiedTime DateTimeOffset? { get; }
    public prop Summary string? { get; }
    public prop Context SessionListingContext? { get; }
    public prop ClientName string? { get; }
    public prop LastClientName string? { get; }

    internal init(sessionId string, startTime DateTimeOffset, modifiedTime DateTimeOffset?, summary string?,
                  context SessionListingContext?, clientName string?, lastClientName string?) {
        SessionId = sessionId
        StartTime = startTime
        ModifiedTime = modifiedTime
        Summary = summary
        Context = context
        ClientName = clientName
        LastClientName = lastClientName
    }
}

public sealed class SessionLifecycleMetadata {
    public prop StartTime DateTimeOffset { get; }
    public prop ModifiedTime DateTimeOffset { get; }
    public prop Summary string? { get; }

    internal init(startTime DateTimeOffset, modifiedTime DateTimeOffset, summary string?) {
        StartTime = startTime
        ModifiedTime = modifiedTime
        Summary = summary
    }
}

// A session.lifecycle notification. Type is one of the SessionLifecycleEventType constants.
public sealed class SessionLifecycleChange {
    public prop Type string { get; }
    public prop SessionId string { get; }
    public prop Metadata SessionLifecycleMetadata? { get; }

    internal init(type string, sessionId string, metadata SessionLifecycleMetadata?) {
        Type = type
        SessionId = sessionId
        Metadata = metadata
    }
}

public enum SessionLogLevel { Info, Warning, Error }

public sealed class SessionLogOptions {
    public prop Level SessionLogLevel?
    public prop Ephemeral bool?
}

internal shared class SdkSessionMetadata {
    private let wireTimestamp Regex = Regex(
        "\\A[0-9]{4}-[0-9]{2}-[0-9]{2}[Tt][0-9]{2}:[0-9]{2}:[0-9]{2}(?:\\.[0-9]+)?(?:[Zz]|[+-][0-9]{2}:[0-9]{2})\\z",
        RegexOptions.CultureInvariant)

    internal func Filter(options SessionListOptions?) SessionListFilter? {
        guard let supplied = options else { return nil }
        return SessionListFilter{
            Cwd: supplied.WorkingDirectory, GitRoot: supplied.GitRoot,
            Repository: supplied.Repository, Branch: supplied.Branch
        }
    }

    internal func Map(wire SessionMetadataWire, method string) SessionMetadata {
        if string.IsNullOrEmpty(wire.SessionId) { throw GalaxyProtocolException("The $method response has a session without sessionId.") }
        let start = ParseTime(wire.StartTime) ?? throw GalaxyProtocolException("The $method response has an invalid startTime.")
        var modified DateTimeOffset? = nil
        if let text = wire.ModifiedTime {
            modified = ParseTime(text) ?? throw GalaxyProtocolException("The $method response has an invalid modifiedTime.")
        }
        return SessionMetadata(wire.SessionId, start, modified, wire.Summary, wire.Context, wire.ClientName, wire.LastClientName)
    }

    internal func MapAll(sessions List[SessionMetadataWire]?, method string) IReadOnlyList[SessionMetadata] {
        let mapped = List[SessionMetadata]()
        if let wires = sessions {
            for wire in wires {
                if wire == nil { throw GalaxyProtocolException("The $method response has a null session.") }
                mapped.Add(Map(wire, method))
            }
        }
        return mapped.AsReadOnly()
    }

    // Fields of the wrong type are ignored; metadata needs both timestamps.
    internal func ReadLifecycle(payload JsonElement) SessionLifecycleChange? {
        guard let type = ReadString(payload, "type"), let id = ReadString(payload, "sessionId") else { return nil }
        var metadata SessionLifecycleMetadata? = nil
        if let raw = SdkJsonMembers.FindLast(payload, "metadata") {
            if let startText = ReadString(raw, "startTime"), let modifiedText = ReadString(raw, "modifiedTime") {
                if let start = ParseTime(startText), let modified = ParseTime(modifiedText) {
                    metadata = SessionLifecycleMetadata(start, modified, ReadString(raw, "summary"))
                }
            }
        }
        return SessionLifecycleChange(type, id, metadata)
    }

    internal func LogLevel(level SessionLogLevel?) SessionLogParamsLevel? {
        guard let value = level else { return nil }
        return SessionLogParamsLevel(switch value {
            case SessionLogLevel.Warning: SessionLogParamsLevel.Warning
            case SessionLogLevel.Error: SessionLogParamsLevel.Error
            default: SessionLogParamsLevel.Info
        })
    }

    private func ReadString(value JsonElement, name string) string? {
        guard let member = SdkJsonMembers.FindLast(value, name) else { return nil }
        if member.ValueKind != JsonValueKind.String { return nil }
        try { return member.GetString() }
        catch (InvalidOperationException) { return nil }
    }

    private func ParseTime(text string?) DateTimeOffset? {
        if text != nil && wireTimestamp.IsMatch(text) &&
           DateTimeOffset.TryParse(text, CultureInfo.InvariantCulture, DateTimeStyles.None, out let parsed) {
            return parsed
        }
        return nil
    }
}
