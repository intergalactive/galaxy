package Galaxy.Tools.SchemaGen

import System
import System.Collections.Generic
import System.IO
import System.Linq
import System.Text.Json

internal class RpcEmitter {
    private let references ApiReferences
    private let wire WireEmitter
    private let methods []RpcLeaf
    private let symbols HashSet[string]

    internal init(methods []RpcLeaf, symbols HashSet[string], references ApiReferences, wire WireEmitter) {
        this.references = references
        this.methods = methods
        this.symbols = symbols
        this.wire = wire
    }

    private func Declare(symbol string) {
        if !symbols.Add(symbol) {
            throw InvalidDataException("Duplicate generated SDK identifier '$symbol'.")
        }
    }

    internal func Tables() string {
        let output = Source()
        let shared = methods.GroupBy(leaf -> leaf.Method, StringComparer.Ordinal)
            .Where(group -> group.Count() > 1).Select(group -> Quote(group.Key)).ToArray()
        output.Line("import System")
        output.Line("import System.Collections.Generic\n")
        for table in []string{"Router", "Metadata", "ExperimentalFields"} {
            let kind = switch table {
                case "Router": "ContractRoute"
                case "Metadata": "ContractMetadata"
                default: "IReadOnlyList[string]"
            }
            let dictionary = "Dictionary[(string, bool), $kind]"
            let name = "Contract${table}Table"
            Declare(name)
            output.Line("public shared class $name {")
            output.Line("    private let entries $dictionary = Create()")
            output.Line("    public func Lookup(method string) $kind? {")
            if shared.Length > 0 {
                output.Line("        if method is ${string.Join(" or ", shared)} { return nil }")
            }
            output.Line("        return LookupIncoming(method) ?? LookupOutgoing(method)")
            output.Line("    }")
            output.Line("    public func LookupIncoming(method string) $kind? -> entries.GetValueOrDefault((method, true))")
            output.Line("    public func LookupOutgoing(method string) $kind? -> entries.GetValueOrDefault((method, false))")
            output.Line("    private func Create() $dictionary {")
            output.Line("        let result = $dictionary()")
            for leaf in methods {
                let incoming = leaf.Direction == RpcDirection.Incoming
                let direction = if incoming { "true" } else { "false" }
                let key = "(${Quote(leaf.Method)}, $direction)"
                let access = Field(leaf.Schema, "access")
                let flags = "ContractAccess(${Flag(access, "localAuthority")}, ${Flag(access, "noExtension")}, ${Flag(access, "ownerOnly")})"
                let visibility = Quote(leaf.Visibility)
                if table == "Router" && leaf.Handling != "engine" {
                    let arity = if leaf.HasParams { "1" } else { "0" }
                    let path = Quote(leaf.Path)
                    output.Line("        result.Add($key, ContractRoute(${Quote(leaf.Scope)}, $path, $arity, $visibility, $flags))")
                } else if table == "Metadata" {
                    let stability = Quote(Text(leaf.Schema, "stability"))
                    let feature = Quote(Text(leaf.Schema, "feature"))
                    output.Line("        result.Add($key, ContractMetadata($stability, $feature, $visibility, $flags, ${Quote(leaf.Handling)}))")
                } else if table == "ExperimentalFields" && incoming && PartialSurface(leaf.Method) {
                    let fields = ExperimentalFields(leaf)
                    output.Line("        result.Add($key, Array.AsReadOnly([]string{${string.Join(", ", fields)}}))")
                }
            }
            output.Line("        return result\n    }\n}\n")
        }
        return output.Finish()
    }

    private func ExperimentalFields(leaf RpcLeaf) []string {
        let fields = SortedSet[string](StringComparer.Ordinal)
        let parameters = Field(leaf.Schema, "params")
        let shape = ObjectShape(references, parameters)
        let stability = ApiShape(references, List[string](), leaf.Method, nil)
        for wire, declarations in shape.Declarations {
            for (field, enclosing) in declarations {
                if stability.HasExperimentalMember(field, enclosing) {
                    let _ = fields.Add(Quote(wire))
                }
                if wire != "callbacks" {
                    continue
                }
                for callback, specs in ObjectShape(references, field).Declarations {
                    if specs.Any(entry -> stability.HasExperimentalMember(entry.Item1, entry.Item2)) {
                        let _ = fields.Add(Quote("callbacks.$callback"))
                    }
                }
            }
        }
        let legacy = Field(parameters, "callbacks")
        if legacy.ValueKind == JsonValueKind.Object {
            for entry in legacy.EnumerateObject() {
                if stability.HasExperimentalMember(entry.Value, parameters) {
                    let _ = fields.Add(Quote(entry.Name))
                }
            }
        }
        return fields.ToArray()
    }

    internal func Proxies() string {
        let output = SdkFile()
        for group in []string{"server", "session"} {
            for access in []string{"public", "internal"} {
                let prefix = if access == "internal" { "Internal" } else { "" }
                let session = group == "session"
                let extra = if session { ", sessionId string" } else { "" }
                let proxy = "$prefix${Identifier(group)}RpcProxy"
                Declare(proxy)
                output.Line("$access class $proxy {")
                output.Line("    private let transport IContractRpcTransport")
                if session {
                    output.Line("    private let sessionId string")
                }
                output.Line("    $access init(transport IContractRpcTransport$extra) {")
                output.Line("        this.transport = transport")
                if session {
                    output.Line("        this.sessionId = sessionId")
                }
                output.Line("    }")
                for leaf in methods {
                    if group == leaf.Scope && access == leaf.Visibility {
                        Declare("$proxy.${Identifier(leaf.Path)}Async")
                        ProxyMethod(output, leaf, session)
                    }
                }
                output.Line("}\n")
            }
        }
        return output.Finish()
    }

    private func ProxyMethod(output Source, leaf RpcLeaf, session bool) {
        output.Line("")
        let access = Field(leaf.Schema, "access")
        if access.ValueKind == JsonValueKind.Object {
            let flags = List[string]()
            for field in access.EnumerateObject() {
                flags.Add("${field.Name}: ${Flag(access, field.Name)}")
            }
            output.Line("    /// Runtime access: ${string.Join(", ", flags)}.")
        }
        Experimental(output, leaf.Experimental)
        let signature = Signature(leaf, Identifier(leaf.Path))
        output.Line("    ${leaf.Visibility} $signature {")
        var parameters = "default(JsonElement)"
        if leaf.HasParams {
            var value = "parameters"
            let bindSerialized = session && wire.BindsSerializedSession(leaf.ParamsName)
            if session && !bindSerialized {
                let shape = ObjectShape(references, Field(leaf.Schema, "params"))
                let copy = List[string]()
                for wire in shape.Fields.Keys {
                    let member = Identifier(wire)
                    let expression = if wire != "sessionId" { "parameters.$member" } else if shape.ConflictingAlternatives.Contains(wire) {
                        "JsonElement.Parse(\"\\\"\" + JsonEncodedText.Encode(sessionId).ToString() + \"\\\"\")"
                    } else { "sessionId" }
                    copy.Add("$member: $expression")
                }
                if shape.HasExtensionData {
                    output.Line("        let extensions = Dictionary[string, JsonElement](parameters.AdditionalProperties)")
                    output.Line("        let _ = extensions.Remove(\"sessionId\")")
                    copy.Add("AdditionalProperties: extensions")
                }
                output.Line("        let bound = ${leaf.ParamsName}{${string.Join(", ", copy)}}")
                value = "bound"
            }
            output.Line("        let payload = JsonSerializer.SerializeToElement($value, RpcJsonContext.Default.${leaf.ParamsName})")
            parameters = if bindSerialized { "ContractWire.BindSession(payload, sessionId)" } else { "payload" }
        }
        let method = Quote(leaf.Method)
        if leaf.Notification {
            output.Line("        token.ThrowIfCancellationRequested()")
            output.Line("        transport.Notify($method, $parameters)")
            output.Line("        return Task.CompletedTask")
        } else {
            let request = if leaf.NullableResult { "RequestNullableAsync" } else { "RequestAsync" }
            output.Line("        return ContractWire.$request(transport, $method, $parameters, RpcJsonContext.Default.${leaf.ResultName}, token)")
        }
        output.Line("    }")
    }

    internal func Handlers() string {
        let output = SdkFile()
        let helpers = List[string]()
        let sessionGroups = SortedSet[string](StringComparer.Ordinal)
        let globalGroups = SortedSet[string](StringComparer.Ordinal)
        sessionGroups.UnionWith([]string{"providerToken", "workflow", "tasks", "sessionFs", "canvas", "documentation", "model"})
        globalGroups.UnionWith([]string{"host", "extensionLaunchProvider", "network", "llmInference", "installations"})
        for leaf in methods {
            if leaf.Scope == "clientSession" {
                let _ = sessionGroups.Add(leaf.Path.Split('.')[0])
            } else if leaf.Scope == "clientGlobal" {
                let _ = globalGroups.Add(leaf.Path.Split('.')[0])
            }
        }
        Declare("ClientRpcHandlers")
        for group in []string{"clientSession", "clientGlobal"} {
            let session = group == "clientSession"
            let groups = if session { sessionGroups } else { globalGroups }
            for name in groups {
                let members = methods.Where(m -> m.Scope == group && m.Path.Split('.')[0] == name).ToArray()
                let qualifier = if !session && sessionGroups.Contains(name) { "Global" } else { "" }
                for access in []string{"public", "internal"} {
                    let visible = members.Where(m -> m.Visibility == access).ToArray()
                    if visible.Length == 0 && (access == "internal" || members.Length > 0) {
                        continue
                    }
                    let prefix = if access == "internal" { "Internal" } else { "" }
                    Handler(output, helpers, name, prefix + qualifier + Identifier(name), access, session, visible)
                }
            }
        }
        output.Line("public shared class ClientRpcHandlers {")
        for line in helpers {
            output.Line(line)
        }
        output.Line("}")
        return output.Finish()
    }

    private func Handler(output Source, helpers List[string], group string, stem string, access string, session bool, members []RpcLeaf) {
        let idArg = if session { ", sessionId string" } else { "" }
        let id = if session { "sessionId" } else { "nil" }
        let contract = "I${stem}Handler"
        Declare(contract)
        Declare("ClientRpcHandlers.Register$stem")
        output.Line("$access interface $contract {")
        if members.Length == 0 || members.Any(m -> m.Experimental) {
            helpers.Add("    @Experimental(\"GALAXY0001\")")
        }
        helpers.Add("    $access func Register$stem(transport IContractRpcTransport$idArg, handler $contract) {")
        for leaf in members {
            let path = if leaf.Path == group { group } else { leaf.Path.Substring(group.Length + 1) }
            let method = Identifier(path)
            Declare("$contract.${method}Async")
            Experimental(output, leaf.Experimental)
            output.Line("    ${Signature(leaf, method)};")
            let arg = if leaf.HasParams { "ContractWire.Read(raw, RpcJsonContext.Default.${leaf.ParamsName}), " } else { "" }
            let invoke = "handler.${method}Async(${arg}token)"
            let reply = if leaf.Notification {
                "ContractWire.CompleteAsync($invoke)"
            } else {
                let serialize = if leaf.NullableResult { "ReplyNullableAsync" } else { "ReplyAsync" }
                "ContractWire.$serialize($invoke, RpcJsonContext.Default.${leaf.ResultName})"
            }
            helpers.Add("        transport.Register(${Quote(leaf.Method)}, $id, (raw, token) -> $reply)")
        }
        output.Line("}\n")
        helpers.Add("    }\n")
    }
}

func Flag(access JsonElement, name string) string -> if Field(access, name).ValueKind == JsonValueKind.True { "true" } else { "false" }

func PartialSurface(method string) bool {
    return method == "connect" || method == "session.create" || method == "session.resume" || method == "session.send"
}

func SdkFile() Source {
    let output = Source()
    output.Line("import System.Collections.Generic")
    output.Line("import System.Diagnostics.CodeAnalysis")
    output.Line("import System.Text.Json")
    output.Line("import System.Threading")
    output.Line("import System.Threading.Tasks\n")
    return output
}

func Signature(leaf RpcLeaf, name string) string {
    let arg = if leaf.HasParams { "parameters ${leaf.ParamsName}, " } else { "" }
    let nullable = if leaf.NullableResult { "?" } else { "" }
    let result = if leaf.Notification { "Task" } else { "Task[${leaf.ResultName}$nullable]" }
    return "func ${name}Async(${arg}token CancellationToken) $result"
}

func Experimental(output Source, experimental bool) {
    if experimental {
        output.Line("    @Experimental(\"GALAXY0001\")")
    }
}
