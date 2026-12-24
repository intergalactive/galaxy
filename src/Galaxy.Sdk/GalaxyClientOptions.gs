package Galaxy.Sdk

import System.Collections.Generic

public class GalaxyClientOptions {
    public prop DataDirectory string?
    public prop ConfigSources IReadOnlyList[string]?
    public prop SecretStore SecretStore?
    public prop ProxyMode ProxyMode?
    public prop LogLevel RuntimeLogLevel?
    public prop FileLogging bool?
    public prop SessionIdleTimeoutSeconds int32?
    public prop RuntimeMemoryLimitBytes int64?
    public prop Experimental bool
    public prop Testing GalaxyTestingOptions?
    public prop Connection RuntimeConnection?
    public prop WorkingDirectory string?
    public prop Env IReadOnlyDictionary[string, string]?
    public prop ApplicationName string?
    public prop ApplicationVersion string?
    public prop IntegrationName string?
    public prop IntegrationVersion string?
}

public sealed class GalaxyTestingOptions {
    public prop Replay GalaxyReplayOptions?
}

public sealed class GalaxyReplayOptions {
    public prop File string?
    public prop Mode ReplayMode?
}

public enum ReplayMode { Replay, Record, Rerecord }

public enum ProxyMode { Environment, Ambient }

public enum RuntimeLogLevel { None, Error, Warning, Info, Debug, All }
