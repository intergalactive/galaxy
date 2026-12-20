package Galaxy.Sdk

import Galaxy.Base.Strings
import Microsoft.Extensions.Logging
import System
import System.Collections
import System.Collections.Generic
import System.ComponentModel
import System.Globalization
import System.IO
import System.Linq
import System.Runtime.InteropServices
import System.Threading

internal shared class SdkStdioLaunch {
    private let collisionWarning Action[ILogger, string, Exception?] = LoggerMessage.Define[string](
        LogLevel.Warning, EventId(3, "SdkInheritedEnvironmentCollision"),
        "Duplicate inherited environment variable {Key}; using the ordinal-first name.")

    internal func Prepare(configuration ClientConfiguration, logger ILogger? = nil,
                          bundledRuntime string? = nil, tcpToken string? = nil) SdkProcessLaunch {
        let arguments = SdkLaunchArguments.Build(configuration)
        let path = configuration.Connection.Path ?? bundledRuntime ??
            throw GalaxyStartupException(InterfaceStrings.Format(StringKeys.S16_029,
                []StringSlot{StringSlot("rid", RunningRid())}))
        let options = configuration.Options
        let windows = OptionCollections.WindowsEnvironment
        let directory = SdkWorkingDirectory.Resolve(options.WorkingDirectory, windows)
        let collisions = List[string]()
        let environment = BuildEnvironment(configuration, windows, collisions.Add)
        if configuration.Connection.Kind == RuntimeConnectionKind.Tcp {
            environment["GALAXY_CONNECTION_TOKEN"] = tcpToken ??
                throw InvalidOperationException("An owned TCP launch requires an effective connection token.")
        }
        if let sink = logger {
            if collisions.Count != 0 {
                let _ = ThreadPool.UnsafeQueueUserWorkItem(_ -> {
                    for key in collisions {
                        try { collisionWarning.Invoke(sink, key, nil) }
                        catch (Exception) { }
                    }
                }, nil)
            }
        }
        return SdkProcessLaunch(path, arguments, true, environment, directory, nativeWindows: windows,
            keyFd: SdkLaunchArguments.KeyDescriptor(configuration))
    }

    private func RunningRid() string {
        let platform = if RuntimeInformation.IsOSPlatform(OSPlatform.Windows) { "win" }
                       else if RuntimeInformation.IsOSPlatform(OSPlatform.OSX) { "osx" }
                       else if RuntimeInformation.IsOSPlatform(OSPlatform.Linux) {
                           SdkUnixSpawn.LinuxUsesGlibc() ? "linux" : "linux-musl"
                       } else { "unknown" }
        return "$platform-${RuntimeInformation.ProcessArchitecture.ToString().ToLowerInvariant()}"
    }

    internal func BuildEnvironment(configuration ClientConfiguration, windows bool, onCollision Action[string],
                                   inherited IEnumerable[KeyValuePair[string, string]]? = nil) Dictionary[string, string] {
        let supplied = configuration.Connection.Env ?? configuration.Options.Env
        var source IEnumerable[KeyValuePair[string, string]] = supplied ?? inherited ?? ReadParentEnvironment()
        if windows && supplied == nil { source = source.OrderBy(entry -> entry.Key, StringComparer.Ordinal) }
        let environment = Dictionary[string, string](StringComparer.Ordinal)
        let warned = HashSet[string](StringComparer.Ordinal)
        for entry in source {
            let key = windows ? OptionCollections.UppercaseAscii(entry.Key) : entry.Key
            if environment.ContainsKey(key) {
                if warned.Add(key) { onCollision.Invoke(key) }
            } else {
                environment.Add(key, entry.Value)
            }
        }
        let _ = environment.Remove("GALAXY_ASKPASS_ENDPOINT")
        environment["GALAXY_RUNTIME_PROCESS_FILE_LOGGING"] = configuration.Options.FileLogging == true ? "1" : "0"
        if let limit = configuration.Options.RuntimeMemoryLimitBytes {
            let key = windows ? "DOTNET_GCHEAPHARDLIMIT" : "DOTNET_GCHeapHardLimit"
            environment[key] = limit.ToString("X", CultureInfo.InvariantCulture)
        }
        return environment
    }

    private func ReadParentEnvironment() List[KeyValuePair[string, string]] {
        let entries = List[KeyValuePair[string, string]]()
        let variables IDictionary = Environment.GetEnvironmentVariables()
        let enumerator = variables.GetEnumerator()
        while enumerator.MoveNext() {
            if let key = enumerator.Key as string, let value = enumerator.Value as string {
                entries.Add(KeyValuePair[string, string](key, value))
            }
        }
        return entries
    }

    internal func Spawn(configuration ClientConfiguration, logger ILogger?, bundledRuntime string? = nil,
                        tcpToken string? = nil, beforeStdioSpawn Action? = nil) SdkStdioChild {
        try {
            if RuntimeInformation.IsOSPlatform(OSPlatform.Linux) {
                if let fd = SdkLaunchArguments.KeyDescriptor(configuration) {
                    SdkUnixSpawn.ValidateLinuxKeyDestination(fd)
                }
            }
            let launch = Prepare(configuration, logger, bundledRuntime, tcpToken)
            beforeStdioSpawn?.Invoke()
            return SdkStdioChild.Start(launch,
                ignoreInput: configuration.Connection.Kind == RuntimeConnectionKind.Tcp)
        } catch (error Win32Exception) {
            throw SpawnFailed(error, tcpToken)
        } catch (error IOException) {
            throw SpawnFailed(error, tcpToken)
        } catch (error UnauthorizedAccessException) {
            throw SpawnFailed(error, tcpToken)
        } catch (error ArgumentException) {
            throw SpawnFailed(error, tcpToken)
        }
    }

    private func SpawnFailed(error Exception, tcpToken string?) GalaxyStartupException ->
        GalaxyStartupException(tcpToken == nil ? "Could not start the runtime executable." : SdkErrorMessages.RuntimeExited(-1), error)
}
