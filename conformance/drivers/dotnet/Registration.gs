package Galaxy.Conformance.Dotnet

import Galaxy.Conformance
import System
import System.Collections.Generic
import System.IO
import System.Text.Json
import System.Threading
import System.Threading.Tasks

// Registrations are per driver process, completed before the first command.
public class OpRegistry {
    private let handlers Dictionary[string, Func[JsonElement, CancellationToken, Task[JsonElement]]] =
        Dictionary[string, Func[JsonElement, CancellationToken, Task[JsonElement]]](StringComparer.Ordinal)

    public func Register(op string, handler Func[JsonElement, CancellationToken, Task[JsonElement]]) {
        ArgumentException.ThrowIfNullOrWhiteSpace(op)
        if op == "cancel" || op == "observe" || op == "await" {
            throw ArgumentException("'$op' is a protocol operation")
        }
        handlers.Add(op, handler)
    }

    internal func Resolve(op string) Func[JsonElement, CancellationToken, Task[JsonElement]]? {
        return handlers.GetValueOrDefault(op)
    }
}

public class WireConnection {
    public let Path string
    public let Args []string

    public init(clientOptions JsonElement) {
        let connection = clientOptions.GetProperty("connection")
        Path = SuiteJson.Text(connection, "path")
        if string.IsNullOrWhiteSpace(Path) {
            throw InvalidDataException("connection.path is required")
        }
        let arguments = List[string]()
        if connection.TryGetProperty("args", out let args) {
            for argument in args.EnumerateArray() {
                arguments.Add(argument.GetString() ?? throw InvalidDataException("expected a string in connection.args"))
            }
        }
        Args = arguments.ToArray()
    }
}

public class ErrorDetails {
    public let Kind string
    public let Code int32?
    public let Problems ([]string)?

    internal init(kind string, code int32?, problems ([]string)?) {
        Kind = kind
        Code = code
        Problems = problems
    }
}

public class ErrorKindMapper {
    private let rules List[Func[Exception, ErrorDetails?]] = List[Func[Exception, ErrorDetails?]]()

    public init() {
        Register[OperationCanceledException]("cancelled")
        Register[TimeoutException]("timeout")
    }

    public func Register[T](kind string) {
        Register[T](kind, nil, nil)
    }

    public func Register[T](kind string, code Func[T, int32]?, problems Func[T, []string]?) {
        if !ErrorKinds.IsMatchable(kind) {
            throw ArgumentException("unknown error kind '$kind'")
        }
        rules.Insert(0, e -> {
            if e is T typed {
                return ErrorDetails(kind, code?.Invoke(typed), problems?.Invoke(typed))
            }
            return nil
        })
    }

    public func Map(error Exception) ErrorDetails {
        for rule in rules {
            if let match = rule(error) {
                return match
            }
        }
        return ErrorDetails("other", nil, nil)
    }
}
