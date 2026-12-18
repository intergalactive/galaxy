package Galaxy.Sdk.Tests

import Galaxy.Sdk
import System
import System.Collections.Generic
import System.IO
import System.Linq
import Xunit

public class ClientOptionsTests {
    @Fact
    public func ReportsASummaryFollowedByEachProblemOnItsOwnLine() {
        let error = Assert.Throws[GalaxyClientOptionsException](() -> {
            let _ = GalaxyClient(GalaxyClientOptions{
                DataDirectory: "relative",
                SessionIdleTimeoutSeconds: -1,
                RuntimeMemoryLimitBytes: 0
            })
        })

        Assert.Equal(3, error.Problems.Count)
        Assert.StartsWith("DataDirectory ", error.Problems[0])
        Assert.StartsWith("SessionIdleTimeoutSeconds ", error.Problems[1])
        Assert.StartsWith("RuntimeMemoryLimitBytes ", error.Problems[2])
        Assert.StartsWith("Invalid client options.\n", error.Message)
        Assert.Equal(error.Problems.ToArray(), error.Message.Split('\n').Skip(1).ToArray())
    }

    @Fact
    public func DoesNotCheckOrCreateTheDataDirectory() {
        let missing = UnusedAbsolutePath()
        Assert.False(Directory.Exists(missing))

        let client = GalaxyClient(GalaxyClientOptions{
            DataDirectory: missing, ConfigSources: []string{missing}, WorkingDirectory: missing
        })

        Assert.Equal(RuntimeConnectionKind.Stdio, client.Connection.Kind)
        Assert.Equal(missing, client.Configuration.Options.DataDirectory)
        Assert.Null(client.Identity)
        Assert.False(Directory.Exists(missing))
    }

    @Fact
    public func DefaultConnectionDoesNotReadTheRuntimePathFromTheEnvironment() {
        let variable = "GALAXY_RUNTIME_PATH"
        let previous = Environment.GetEnvironmentVariable(variable)
        try {
            Environment.SetEnvironmentVariable(variable, UnusedAbsolutePath())
            let options = GalaxyClientOptions{DataDirectory: UnusedAbsolutePath()}
            let client = GalaxyClient(options)

            Assert.Null(options.Connection)
            Assert.Null(options.Env)
            Assert.Null(client.Connection.Path)
            Assert.Null(client.Configuration.Options.Env)
            Assert.Equal(RuntimeConnectionKind.Stdio, client.Connection.Kind)
        } finally {
            Environment.SetEnvironmentVariable(variable, previous)
        }
    }

    @Fact
    public func SnapshotsTheCallerOptionsAndLaunchCollections() {
        let directory = UnusedAbsolutePath()
        let configSources = []string{directory}
        let args = []string{"--offline"}
        let env = Dictionary[string, string]()
        env.Add("EXPLICIT", "value")
        let options = GalaxyClientOptions{
            DataDirectory: directory, ConfigSources: configSources, Connection: RuntimeConnection.ForStdio(args: args, env: env)
        }
        env["EXPLICIT"] = "changed before client construction"
        Assert.Equal("value", options.Connection!!.Env!!["EXPLICIT"])
        let client = GalaxyClient(options)

        options.DataDirectory = "relative"
        configSources[0] = "relative"
        args[0] = "--port"
        env["EXPLICIT"] = "other"

        Assert.Equal(directory, client.Configuration.Options.DataDirectory)
        Assert.Equal(directory, Assert.Single(client.Configuration.Options.ConfigSources!!))
        Assert.Equal("--offline", Assert.Single(client.Connection.Args!!))
        Assert.Equal("value", client.Connection.Env!!["EXPLICIT"])
    }

    @Theory
    @InlineData(0, "Env")
    @InlineData(1, "Connection.Env")
    @InlineData(2, "Connection.Env")
    public func CollectsNullAndDuplicateEnvKeysAlongsideAnInvalidDataDirectory(source int32, optionName string) {
        let distinctKeys = Dictionary[string, string](ReferenceEqualityComparer.Instance)
        distinctKeys.Add(String('K', 3), "first")
        distinctKeys.Add(String('K', 3), "second")

        let entries = distinctKeys.ToList()
        entries.Add(KeyValuePair[string, string](nil, "invalid"))
        let env = EnvironmentEntries(entries)
        let options = GalaxyClientOptions{DataDirectory: "relative"}
        switch source {
            case 0 { options.Env = env }
            case 1 { options.Connection = RuntimeConnection.ForStdio(env: env) }
            default { options.Connection = RuntimeConnection.ForTcp(env: env) }
        }

        let error = Assert.Throws[GalaxyClientOptionsException](() -> { let _ = GalaxyClient(options) })
        Assert.Equal(3, error.Problems.Count)
        Assert.StartsWith("DataDirectory ", error.Problems[0])
        Assert.StartsWith("$optionName contains a key that is null", error.Problems[1])
        Assert.StartsWith("$optionName contains duplicate keys", error.Problems[2])
    }

    @Theory
    @InlineData("ſDK_SETTING", "SDK_SETTING", false)
    @InlineData("sdk_setting", "SDK_SETTING", true)
    @InlineData("é", "É", true)
    public func EnvCollisionAndLaunchSnapshotUseTheSamePlatformIdentity(first string, second string, windowsCollision bool) {
        let env = Dictionary[string, string](StringComparer.Ordinal)
        env.Add(first, "first")
        env.Add(second, "second")
        let entries = OptionCollections.SnapshotEnv(env)
        for windows in []bool{false, true} {
            let problems = List[string]()
            ClientConfiguration.ValidateEnv(entries, "Env", problems, windows)
            if windows && windowsCollision {
                Assert.StartsWith("Env contains duplicate keys", Assert.Single(problems))
            } else {
                Assert.Empty(problems)
                let snapshot = OptionCollections.FreezeValidatedEnv(entries, windows)!!
                Assert.Equal(2, snapshot.Count)
                Assert.Equal("first", snapshot[first])
                Assert.Equal("second", snapshot[second])
            }
        }
    }

    @Fact
    public func EnvLaunchSpellingUppercasesOnlyAsciiAndSupportsOrdinalIgnoreCaseLookup() {
        let env = Dictionary[string, string]()
        env.Add("mIxEd_é", "value")
        let entries = OptionCollections.SnapshotEnv(env)
        let windows = OptionCollections.FreezeValidatedEnv(entries, true)!!
        Assert.Equal("MIXED_é", Assert.Single(windows.Keys))
        Assert.Equal("value", windows["mixed_É"])
        let unix = OptionCollections.FreezeValidatedEnv(entries, false)!!
        Assert.Equal("mIxEd_é", Assert.Single(unix.Keys))
        Assert.False(unix.ContainsKey("MIXED_é"))
    }

    @Theory
    @InlineData("\\\\server", false)
    @InlineData("\\\\server\\", false)
    @InlineData("\\\\server\\\\share", false)
    @InlineData("\\\\\\share", false)
    @InlineData("\\\\?\\C:relative", false)
    @InlineData("\\\\?\\C:/dir", false)
    @InlineData("\\\\?\\UNC\\server", false)
    @InlineData("\\\\?\\UNC\\server\\", false)
    @InlineData("\\\\?\\UNC\\server\\\\share", false)
    @InlineData("\\\\?\\Volume{01234567-89ab-cdef-0123-456789abcdef}", false)
    @InlineData("\\\\?\\Volume{01234567-89ab-cdef-0123-456789abcdef}/dir", false)
    @InlineData("\\\\?\\Volume{z1234567-89ab-cdef-0123-456789abcdef}\\dir", false)
    @InlineData("\\\\?\\Volume{+1234567-89ab-cdef-0123-456789abcdef}\\dir", false)
    @InlineData("\\\\?\\Volume01234567-89ab-cdef-0123-456789abcdef\\dir", false)
    @InlineData("\\\\server\\share", true)
    @InlineData("\\\\server\\share\\dir", true)
    @InlineData("\\\\?\\C:\\dir", true)
    @InlineData("\\\\?\\UNC\\server\\share", true)
    @InlineData("\\\\?\\UNC\\server\\share\\dir", true)
    @InlineData("\\\\?\\Volume{01234567-89ab-cdef-0123-456789abcdef}\\", true)
    @InlineData("\\\\?\\volume{01234567-89AB-CDEF-0123-456789ABCDEF}\\dir", true)
    public func WindowsQualifiedPathsRequireCompleteRoots(path string, expected bool) {
        Assert.Equal(expected, WindowsPath.HasAbsoluteRoot(path))
        if Path.DirectorySeparatorChar == '\\' {
            let options = GalaxyClientOptions{DataDirectory: path}
            if expected {
                let _ = GalaxyClient(options)
            } else {
                let error = Assert.Throws[GalaxyClientOptionsException](() -> { let _ = GalaxyClient(options) })
                Assert.StartsWith("DataDirectory ", Assert.Single(error.Problems))
            }
        }
    }

    @Fact
    public func CollectsInvalidValuesAndConflictingEnvironmentsWithoutEchoingTheirValues() {
        let env = Dictionary[string, string]()
        env.Add("EXPLICIT", "secret\0value")
        let connectionEnv = Dictionary[string, string]()
        connectionEnv.Add("=INVALID", "value")
        let error = Assert.Throws[GalaxyClientOptionsException](() -> {
            let _ = GalaxyClient(GalaxyClientOptions{
                ConfigSources: []string{"relative-source", "other-relative-source"},
                SecretStore: SecretStore(SecretStoreKind.EncryptedFile, SecretStoreKey(SecretStoreKeyKind.File, file: "relative-key")),
                ProxyMode: ProxyMode(200),
                LogLevel: RuntimeLogLevel(200),
                WorkingDirectory: "",
                Env: env,
                Connection: RuntimeConnection.ForTcp(65536, "", "", []string{"nul\0arg"}, connectionEnv, RuntimeFraming(200))
            })
        })

        Assert.Equal([]string{
            "DataDirectory", "ConfigSources[0]", "ConfigSources[1]", "SecretStore.Key.File",
            "ProxyMode", "LogLevel", "WorkingDirectory", "Env", "Connection.Framing", "Connection.Path", "Connection.Args[0]",
            "Env", "Connection.Env", "Connection.Port", "Connection.ConnectionToken"
        }, error.Problems.Select(problem -> problem.Split(' ')[0]).ToArray())
        Assert.DoesNotContain("secret", error.Message)
    }

    @Fact
    public func ChecksSecretKeyShapeIndependentlyOfRuntimeAvailability() {
        let fileKey = SecretStoreKey(SecretStoreKeyKind.File, file: UnusedAbsolutePath())
        let descriptorKey = SecretStoreKey(SecretStoreKeyKind.FileDescriptor, fileDescriptor: 3)
        let windows = Path.DirectorySeparatorChar == '\\'
        let platformKey = windows ? SecretStoreKey(SecretStoreKeyKind.Dpapi) : descriptorKey
        for key in []SecretStoreKey{fileKey, platformKey} {
            let _ = GalaxyClient(GalaxyClientOptions{
                DataDirectory: UnusedAbsolutePath(), SecretStore: SecretStore(SecretStoreKind.EncryptedFile, key)
            })
        }

        let incompatible = SecretStoreKey(SecretStoreKeyKind.FileDescriptor, fileDescriptor: -1, file: "unexpected")
        for store in []SecretStore{
            SecretStore(SecretStoreKind.EncryptedFile),
            SecretStore(SecretStoreKind.EncryptedFile, incompatible),
            SecretStore(SecretStoreKind.Memory, fileKey),
            SecretStore(SecretStoreKind(200))
        } {
            let error = Assert.Throws[GalaxyClientOptionsException](() -> {
                let _ = GalaxyClient(GalaxyClientOptions{DataDirectory: UnusedAbsolutePath(), SecretStore: store})
            })
            Assert.All(error.Problems, problem -> Assert.StartsWith("SecretStore.", problem))
            Assert.Equal(store.Key == incompatible ? (windows ? 3 : 2) : 1, error.Problems.Count)
        }
    }

    @Fact
    public func AggregatesUnsupportedSecretKeyKindWithOtherOptionsProblems() {
        let windows = Path.DirectorySeparatorChar == '\\'
        let key = windows ? SecretStoreKey(SecretStoreKeyKind.FileDescriptor, fileDescriptor: 3) :
            SecretStoreKey(SecretStoreKeyKind.Dpapi)
        let error = Assert.Throws[GalaxyClientOptionsException](() -> {
            let _ = GalaxyClient(GalaxyClientOptions{
                DataDirectory: "relative",
                SecretStore: SecretStore(SecretStoreKind.EncryptedFile, key),
                RuntimeMemoryLimitBytes: 0
            })
        })

        Assert.Equal(3, error.Problems.Count)
        Assert.StartsWith("DataDirectory ", error.Problems[0])
        Assert.StartsWith("SecretStore.Key.Kind " + (windows ? "FileDescriptor" : "Dpapi"), error.Problems[1])
        Assert.StartsWith("RuntimeMemoryLimitBytes ", error.Problems[2])
    }

    @Fact
    public func ExternalConnectionRejectsEvenExplicitDefaultLaunchOptions() {
        let error = Assert.Throws[GalaxyClientOptionsException](() -> {
            let _ = GalaxyClient(GalaxyClientOptions{
                DataDirectory: UnusedAbsolutePath(),
                ConfigSources: Array.Empty[string](),
                SecretStore: SecretStore(SecretStoreKind.Memory),
                ProxyMode: ProxyMode.Environment,
                LogLevel: RuntimeLogLevel.None,
                FileLogging: false,
                SessionIdleTimeoutSeconds: 0,
                RuntimeMemoryLimitBytes: 1,
                Connection: RuntimeConnection.ForUri("8080")
            })
        })

        Assert.Equal([]string{
            "DataDirectory", "ConfigSources", "SecretStore", "ProxyMode", "LogLevel", "FileLogging",
            "SessionIdleTimeoutSeconds", "RuntimeMemoryLimitBytes"
        }, error.Problems.Select(problem -> problem.Split(' ')[0]).ToArray())
    }

    @Theory
    @InlineData("8080", "localhost", 8080)
    @InlineData("h:1", "h", 1)
    @InlineData("[::1]:8080", "::1", 8080)
    @InlineData("[fe80::1%my-interface]:8080", "fe80::1%my-interface", 8080)
    @InlineData("http://h:65535", "h", 65535)
    public func ExternalConnectionParsesTheP02AddressForms(url string, host string, port int32) {
        let client = GalaxyClient(GalaxyClientOptions{
            Connection: RuntimeConnection.ForUri(url, framing: RuntimeFraming.Ndjson),
            Experimental: true, ApplicationName: "editor", IntegrationName: "", IntegrationVersion: "1.0"
        })
        Assert.False(client.Connection.OwnsRuntime)
        Assert.Equal(RuntimeFraming.Ndjson, client.Connection.Framing)
        let address = client.Configuration.ExternalAddress!!
        Assert.Equal(host, address.Host)
        Assert.Equal(port, address.Port)
        let identity = client.Identity!!
        Assert.Equal("editor", identity.EditorName)
        Assert.Null(identity.ExtensionName)
        Assert.Equal("1.0", identity.ExtensionVersion)
    }

    @Theory
    @InlineData("")
    @InlineData("https://x:1")
    @InlineData("h:0")
    @InlineData("65536")
    @InlineData("::1:8080")
    @InlineData("[fe80::1%]:8080")
    @InlineData("http://h")
    @InlineData("http://user@h:80")
    @InlineData("http://h:1/rpc")
    @InlineData("unix:/example")
    @InlineData("ws://h:8080/")
    public func ExternalConnectionRejectsMissingInvalidAndNonP02Addresses(url string) {
        let error = Assert.Throws[GalaxyClientOptionsException](() -> {
            let _ = GalaxyClient(GalaxyClientOptions{Connection: RuntimeConnection.ForUri(url)})
        })
        Assert.StartsWith("Connection.Url ", Assert.Single(error.Problems))
    }

    @Fact
    public func OwnedTcpAcceptsZeroWithoutGeneratingAConnectionTokenInTheConstructor() {
        let client = GalaxyClient(GalaxyClientOptions{
            DataDirectory: UnusedAbsolutePath(), Connection: RuntimeConnection.ForTcp(0)
        })
        Assert.True(client.Connection.OwnsRuntime)
        Assert.Null(client.Connection.ConnectionToken)
        Assert.Null(client.Configuration.ExternalAddress)
    }

    private func UnusedAbsolutePath() string -> Path.Combine(AppContext.BaseDirectory, "missing-" + Guid.NewGuid().ToString("N"))
}
