package Galaxy.Base.Processes

import Galaxy.Base.Configuration
import System
import System.Collections.Generic
import System.Collections.ObjectModel
import System.IO

// An owned snapshot. Callers may reuse it for concurrent launches.
public class ContainmentLaunch {
    public let FileName string
    public let WorkingDirectory string
    public let Arguments IReadOnlyList[string]
    public let Environment IReadOnlyDictionary[string, string?]

    public init(fileName string, arguments IEnumerable[string]? = nil, workingDirectory string? = nil,
                environment IEnumerable[KeyValuePair[string, string?]]? = nil) {
        ArgumentNullException.ThrowIfNull(fileName)
        if !Path.IsPathFullyQualified(fileName) {
            throw ArgumentException("Containment requires an absolute executable path.", nameof(fileName))
        }
        FileName = WithoutNul(fileName)
        WorkingDirectory = if String.IsNullOrEmpty(workingDirectory) { Directory.GetCurrentDirectory() }
                           else { Path.GetFullPath(WithoutNul(workingDirectory)) }
        let args = List[string]()
        if arguments != nil {
            for argument in arguments {
                args.Add(WithoutNul(argument))
            }
        }
        Arguments = args.AsReadOnly()
        let variables = Dictionary[string, string?](if OperatingSystem.IsWindows() { StringComparer.OrdinalIgnoreCase }
                                                     else { StringComparer.Ordinal })
        let source = environment ?? OperationalKnobEnvironment.InheritForChild(fileName)
        for entry in source {
            variables[WithoutNul(entry.Key)] = if let value = entry.Value { WithoutNul(value) } else { nil }
        }
        Environment = ReadOnlyDictionary[string, string?](variables)
    }

    shared {
        private func WithoutNul(value string) string {
            ArgumentNullException.ThrowIfNull(value)
            if value.Contains('\0') {
                throw ArgumentException("Process launch strings cannot contain NUL.")
            }
            return value
        }
    }
}
