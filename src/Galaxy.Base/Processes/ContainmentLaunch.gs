package Galaxy.Base.Processes

import System
import System.Collections.Generic
import System.Collections.ObjectModel
import System.Diagnostics
import System.IO

// An owned snapshot. Callers may reuse it for concurrent launches.
public class ContainmentLaunch {
    public let FileName string
    public let WorkingDirectory string
    public let Arguments IReadOnlyList[string]
    private let childEnvironment IReadOnlyDictionary[string, string?]
    private prop imageIdentity ExecutableIdentity?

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
        let source = environment ?? ProcessStartInfo(fileName).Environment
        for entry in source {
            variables[WithoutNul(entry.Key)] = if let value = entry.Value { WithoutNul(value) } else { nil }
        }
        childEnvironment = ReadOnlyDictionary[string, string?](variables)
    }

    internal func WithArguments(arguments IEnumerable[string]) ContainmentLaunch {
        let launch = ContainmentLaunch(FileName, arguments, WorkingDirectory, childEnvironment)
        launch.imageIdentity = imageIdentity
        return launch
    }

    internal func BindImage(identity ExecutableIdentity) { imageIdentity = identity }

    internal func OpenVerifiedImage() ExecutableImage? ->
        if let identity = imageIdentity { ExecutableImage.OpenVerified(FileName, identity) } else { nil }

    // The compiled architecture guard restricts this to the subprocess launch path.
    internal func EnvironmentForSpawn() IReadOnlyDictionary[string, string?] -> childEnvironment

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
