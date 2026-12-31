package Galaxy.Sdk

import System
import System.Collections.Generic
import System.Linq
import System.Text.Json

public open class GalaxyError : Exception {
    public init(message string, innerException Exception? = nil) : base(message, innerException) { }
}

public class GalaxyClientOptionsException : ArgumentException {
    public prop Problems IReadOnlyList[string] { get; }

    public convenience init(problems IEnumerable[string]) {
        init(problems.ToArray())
    }

    private init(problems []string) : base(
        problems.Length == 0 ? "Invalid client options." : "Invalid client options.\n" + string.Join("\n", problems)
    ) {
        Problems = Array.AsReadOnly(problems)
    }
}

public class GalaxyStartupException : GalaxyError {
    public init(message string, innerException Exception? = nil) : base(message, innerException) { }
}

public class GalaxyProtocolException : GalaxyError {
    public init(message string, innerException Exception? = nil) : base(message, innerException) { }
}

public class GalaxyRpcException : GalaxyError {
    private let remoteStack string?
    public prop Code int32 { get; }
    public prop Data JsonElement? { get; }
    public override prop StackTrace string? -> remoteStack ?? base.StackTrace

    public init(code int32, message string, data JsonElement? = nil) : base(message) {
        Code = code
        if let payload = data {
            if payload.ValueKind != JsonValueKind.Undefined {
                Data = payload.Clone()
                remoteStack = RpcErrors.ReadStack(payload)
            }
        }
    }
}

public class GalaxySessionException : GalaxyError {
    private let remoteStack string?
    public prop Data JsonElement { get; }
    public override prop StackTrace string? -> remoteStack ?? base.StackTrace

    internal init(message string, data JsonElement, stack string?) : base(message) {
        Data = data.Clone()
        remoteStack = stack
    }
}

public class SessionDisconnectedException : GalaxyError {
    public init() : base(SdkErrorMessages.SessionDisconnected()) { }
}

public class FeatureUnavailableException : GalaxyError {
    public prop Feature string { get; }

    public init(feature string) : base(SdkErrorMessages.S16021(feature)) {
        Feature = feature
    }
}

public class ExperimentalNotEnabledException : GalaxyError {
    public prop Method string { get; }
    public prop Fields IReadOnlyList[string] { get; }

    public convenience init(method string, fields IEnumerable[string]) {
        init(method, fields.ToArray())
    }

    private init(method string, fields []string) : base(SdkErrorMessages.S16022(fields)) {
        Method = method
        Fields = Array.AsReadOnly(fields)
    }
}

public class GalaxyRunAbortedException : GalaxyError {
    public init() : base(SdkErrorMessages.S16013()) { }
}

public class StructuredOutputException : GalaxyError {
    public prop RawContent string? { get; }
    public prop Problems IReadOnlyList[string] { get; }

    internal convenience init(rawContent string?, problem string, innerException Exception? = nil) {
        init(rawContent, []string{problem}, innerException)
    }

    // The message carries the first problem; Problems lists all of them in order.
    internal init(rawContent string?, problems []string, innerException Exception? = nil) :
        base(SdkErrorMessages.S16023(problems[0]), innerException) {
        RawContent = rawContent
        Problems = Array.AsReadOnly(problems)
    }
}
