package Galaxy.Sdk

import Galaxy.Contracts
import Microsoft.Extensions.AI
import System
import System.Collections.Generic
import System.Text.Json
import System.Threading
import System.Threading.Tasks

public sealed class SessionConfig {
    internal prop WireSessionId OptionalSessionCreateParamsSessionId { get; private set; }
    internal prop SubAgentStreamingOverride bool? { get; private set; }

    public prop Model string?
    public prop SessionId string? {
        get { return WireSessionId.Value }
        set { WireSessionId = OptionalSessionCreateParamsSessionId(value) }
    }
    public prop Tools IReadOnlyList[AIFunctionDeclaration]?
    public prop AvailableTools IReadOnlyList[string]?
    public prop ExcludedTools IReadOnlyList[string]?
    public prop SystemMessage SystemMessageConfig?
    public prop WorkingDirectory string?
    public prop Streaming bool?
    public prop IncludeSubAgentStreamingEvents bool {
        get { return SubAgentStreamingOverride ?? true }
        set { SubAgentStreamingOverride = value }
    }
    public prop OnEvent Action[SessionEvent]?
    internal prop OnUserInputRequest Func[JsonElement?, CancellationToken, Task[JsonElement]]?
    public prop Provider ProviderConfig?
    public prop Providers IReadOnlyList[NamedProvider]?
    public prop Models IReadOnlyList[ProviderModel]?
    public prop EnableConfigDiscovery bool?
    public prop EnableEnvironmentContext bool?
    public prop ShellInitProfile ShellInitProfile?
    public prop ShellProcessFlags IReadOnlyList[string]?
    public prop ShellToolProcessFlags IReadOnlyList[string]?
}

public enum ShellInitProfile { None, NonInteractive }

public sealed class SessionResumeOptions {
    public prop ShellInitProfile ShellInitProfile?
    public prop ShellProcessFlags IReadOnlyList[string]?
    public prop ShellToolProcessFlags IReadOnlyList[string]?
}

public sealed class ToolSet : List[string] {
    public func AddBuiltIn(name string) ToolSet {
        Add("builtin:" + name)
        return this
    }

    public func AddMcp(name string) ToolSet {
        Add("mcp:" + name)
        return this
    }

    public func AddCustom(name string) ToolSet {
        Add("custom:" + name)
        return this
    }

    public func AddBuiltIn(names IEnumerable[string]) ToolSet {
        for name in names { let _ = AddBuiltIn(name) }
        return this
    }

    public func AddMcp(names IEnumerable[string]) ToolSet {
        for name in names { let _ = AddMcp(name) }
        return this
    }

    public func AddCustom(names IEnumerable[string]) ToolSet {
        for name in names { let _ = AddCustom(name) }
        return this
    }
}

public enum SystemMessageMode { Append, Replace }

public sealed class SystemMessageConfig {
    public prop Mode SystemMessageMode?
    public prop Content string?
    public prop ContentBlocks IReadOnlyList[JsonElement]?

    internal func ToWire() SessionCreateSystemMessage {
        let content = Content
        let blocks = ContentBlocks
        if content != nil && blocks != nil {
            throw ArgumentException("Specify either system message text or content blocks, not both.", nameof(ContentBlocks))
        }
        let result = SessionCreateSystemMessage()
        if Mode == SystemMessageMode.Replace {
            if content == nil && blocks == nil {
                throw ArgumentException("A replacement system message requires content.", nameof(Content))
            }
            result.Mode = SessionCreateSystemMessageMode(SessionCreateSystemMessageMode.Replace)
        } else if Mode == SystemMessageMode.Append {
            result.Mode = SessionCreateSystemMessageMode(SessionCreateSystemMessageMode.Append)
        } else if Mode != nil {
            throw ArgumentException("Unsupported system message mode.")
        }
        if content != nil {
            result.Content = JsonSerializer.SerializeToElement(content, RpcJsonContext.Default.String)
        } else if blocks != nil {
            result.Content = JsonSerializer.SerializeToElement(List[JsonElement](blocks), RpcJsonContext.Default.ListJsonElement)
        }
        return result
    }
}
