package Galaxy.Sdk

import Microsoft.Extensions.AI
import System
import System.Collections.Generic
import System.Reflection
import System.Text.Json
import System.Threading
import System.Threading.Tasks

public sealed class GalaxyToolNamespace(Name string, Description string? = nil) { }

public sealed class GalaxyToolOptions {
    public prop Name string?
    public prop Description string?
    public prop Title string?
    public prop OverridesBuiltInTool bool?
    public prop SkipPermission bool?
    public prop IsTerminal bool?
    public prop Idempotent bool?
    public prop Defer string?
    public prop Metadata JsonElement?
    public prop Namespace GalaxyToolNamespace?
}

public shared class GalaxyTool {
    public const OverrideKey string = "is_override"
    public const SkipPermissionKey string = "skip_permission"
    public const TerminalKey string = "is_terminal"
    public const IdempotentKey string = "idempotent"
    public const DeferKey string = "defer"
    public const MetadataKey string = "metadata"
    public const NamespaceKey string = "namespace"
    public const TitleKey string = "title"

    public func DefineTool(handler Delegate, options GalaxyToolOptions? = nil,
                           factoryOptions AIFunctionFactoryOptions? = nil) AIFunction {
        if handler == nil { throw ArgumentNullException(nameof(handler)) }
        let configure = factoryOptions?.ConfigureParameterBinding
        let created = AIFunctionFactoryOptions{
            SerializerOptions: factoryOptions?.SerializerOptions,
            JsonSchemaCreateOptions: factoryOptions?.JsonSchemaCreateOptions,
            Name: options?.Name ?? factoryOptions?.Name,
            Description: options?.Description ?? factoryOptions?.Description,
            AdditionalProperties: Flags(factoryOptions?.AdditionalProperties, options),
            ConfigureParameterBinding: (parameter ParameterInfo) -> BindParameter(parameter, configure),
            MarshalResult: factoryOptions?.MarshalResult ?? PassResult,
            ExcludeResultSchema: factoryOptions?.ExcludeResultSchema ?? false
        }
        let function = AIFunctionFactory.Create(handler, created)
        let _ = SdkToolDeclarations.Describe(function, "handler")
        return function
    }

    private func BindParameter(parameter ParameterInfo,
                               configure Func[ParameterInfo, AIFunctionFactoryOptions.ParameterBindingOptions]?) AIFunctionFactoryOptions.ParameterBindingOptions {
        if parameter.ParameterType == typeof(ToolInvocation) {
            return AIFunctionFactoryOptions.ParameterBindingOptions{BindParameter: ReadInvocation, ExcludeFromSchema: true}
        }
        if let custom = configure { return custom.Invoke(parameter) }
        return default(AIFunctionFactoryOptions.ParameterBindingOptions)
    }

    private func ReadInvocation(parameter ParameterInfo, arguments AIFunctionArguments) object? {
        if let context = arguments.Context {
            if context.TryGetValue(typeof(ToolInvocation), out let invocation) { return invocation }
        }
        throw ArgumentException("The tool invocation is available only when the Galaxy SDK invokes the tool.", parameter.Name)
    }

    private func PassResult(result object?, type Type?, token CancellationToken) ValueTask[object?] -> ValueTask[object?](result)

    private func Flags(inherited IReadOnlyDictionary[string, object?]?, options GalaxyToolOptions?) IReadOnlyDictionary[string, object?]? {
        if options == nil { return inherited }
        let flags = Dictionary[string, object?](StringComparer.Ordinal)
        if let source = inherited {
            for entry in source { flags[entry.Key] = entry.Value }
        }
        if let title = options.Title { flags[TitleKey] = title }
        if let value = options.OverridesBuiltInTool { flags[OverrideKey] = value }
        if let value = options.SkipPermission { flags[SkipPermissionKey] = value }
        if let value = options.IsTerminal { flags[TerminalKey] = value }
        if let value = options.Idempotent { flags[IdempotentKey] = value }
        if let value = options.Defer { flags[DeferKey] = value }
        if let value = options.Metadata { flags[MetadataKey] = value }
        if let value = options.Namespace { flags[NamespaceKey] = value }
        return flags
    }
}

public shared class BuiltInTools {
    // Built-ins that never touch host state outside the session; ToolSet.AddBuiltIn qualifies them.
    public let Isolated IReadOnlyList[string] = Array.AsReadOnly([]string{
        "ask_user", "task_complete", "exit_plan_mode", "task", "read_agent", "write_agent", "list_agents", "send_inbox", "skill"
    })
}

public sealed class ToolInvocation {
    public let SessionId string
    public let RequestId string
    public let ToolCallId string?
    public let ToolName string
    public let Arguments JsonElement
    public let AvailableTools IReadOnlyList[JsonElement]?
    public let Traceparent string?
    public let Tracestate string?
    public let AgentId string?
    public let CancellationToken CancellationToken

    internal init(sessionId string, requestId string, toolCallId string?, toolName string, arguments JsonElement,
                  availableTools IReadOnlyList[JsonElement]?, traceparent string?, tracestate string?, agentId string?,
                  cancellationToken CancellationToken) {
        SessionId = sessionId
        RequestId = requestId
        ToolCallId = toolCallId
        ToolName = toolName
        Arguments = arguments
        AvailableTools = availableTools
        Traceparent = traceparent
        Tracestate = tracestate
        AgentId = agentId
        CancellationToken = cancellationToken
    }
}
