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

    private init(
        kind RuntimeConnectionKind, path string?, args IReadOnlyList[string]?, env IReadOnlyDictionary[string, string]?,
        port int32?, connectionToken string?, url string?, framing RuntimeFraming
    ) {
        Kind = kind
        Path = path
        Args = OptionCollections.CopyList(args)
        Env = OptionCollections.CopyEnv(env)
        Port = port
        ConnectionToken = connectionToken
        Url = url
        Framing = framing
    }

    shared {
        public func ForStdio(
            path string? = nil, args IReadOnlyList[string]? = nil, env IReadOnlyDictionary[string, string]? = nil,
            framing RuntimeFraming = RuntimeFraming.ContentLength
        ) RuntimeConnection -> RuntimeConnection(RuntimeConnectionKind.Stdio, path, args, env, nil, nil, nil, framing)

        public func ForTcp(
            port int32? = nil, connectionToken string? = nil, path string? = nil, args IReadOnlyList[string]? = nil,
            env IReadOnlyDictionary[string, string]? = nil, framing RuntimeFraming = RuntimeFraming.ContentLength
        ) RuntimeConnection -> RuntimeConnection(RuntimeConnectionKind.Tcp, path, args, env, port, connectionToken, nil, framing)

        public func ForUri(
            url string, connectionToken string? = nil, framing RuntimeFraming = RuntimeFraming.ContentLength
        ) RuntimeConnection -> RuntimeConnection(RuntimeConnectionKind.Uri, nil, nil, nil, nil, connectionToken, url, framing)
    }
}
