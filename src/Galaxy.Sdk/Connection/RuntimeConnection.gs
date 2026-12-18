package Galaxy.Sdk

import System.Collections.Generic

public enum RuntimeConnectionKind { Stdio, Tcp, Uri }

public enum RuntimeFraming { ContentLength, Ndjson }

public class RuntimeConnection {
    public prop Kind RuntimeConnectionKind { get; }
    public prop Path string? { get; }
    public prop Args IReadOnlyList[string]? { get; }
    public prop Env IReadOnlyDictionary[string, string]? { get; }
    public prop Port int32? { get; }
    public prop ConnectionToken string? { get; }
    public prop Url string? { get; }
    public prop Framing RuntimeFraming { get; }
    public prop OwnsRuntime bool -> Kind != RuntimeConnectionKind.Uri
    internal prop EnvEntries EnvironmentEntries? { get; }

    private init(
        kind RuntimeConnectionKind, path string?, args IReadOnlyList[string]?, env EnvironmentEntries?,
        port int32?, connectionToken string?, url string?, framing RuntimeFraming,
        validatedEnv IReadOnlyDictionary[string, string]? = nil
    ) {
        Kind = kind
        Path = path
        Args = args
        EnvEntries = env
        Env = validatedEnv ?? env
        Port = port
        ConnectionToken = connectionToken
        Url = url
        Framing = framing
    }

    internal func WithValidatedEnv() RuntimeConnection {
        guard let env = EnvEntries else { return this }
        return RuntimeConnection(Kind, Path, Args, env, Port, ConnectionToken, Url, Framing,
            OptionCollections.FreezeValidatedEnv(env, OptionCollections.WindowsEnvironment))
    }

    shared {
        public func ForStdio(
            path string? = nil, args IReadOnlyList[string]? = nil, env IReadOnlyDictionary[string, string]? = nil,
            framing RuntimeFraming = RuntimeFraming.ContentLength
        ) RuntimeConnection -> RuntimeConnection(RuntimeConnectionKind.Stdio, path, OptionCollections.CopyList(args),
            OptionCollections.SnapshotEnv(env), nil, nil, nil, framing)

        public func ForTcp(
            port int32? = nil, connectionToken string? = nil, path string? = nil, args IReadOnlyList[string]? = nil,
            env IReadOnlyDictionary[string, string]? = nil, framing RuntimeFraming = RuntimeFraming.ContentLength
        ) RuntimeConnection -> RuntimeConnection(RuntimeConnectionKind.Tcp, path, OptionCollections.CopyList(args),
            OptionCollections.SnapshotEnv(env), port, connectionToken, nil, framing)

        public func ForUri(
            url string, connectionToken string? = nil, framing RuntimeFraming = RuntimeFraming.ContentLength
        ) RuntimeConnection -> RuntimeConnection(RuntimeConnectionKind.Uri, nil, nil, nil, nil, connectionToken, url, framing)
    }
}
