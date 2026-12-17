package Galaxy.Tools.SchemaGen

import System
import System.Collections.Generic
import System.Linq
import System.Text.Json

internal class RpcEmitter {
    private let api JsonElement
    private let methods []RpcLeaf

    internal init(api JsonElement, methods []RpcLeaf) {
        this.api = api
        this.methods = methods
    }

    internal func Tables() string {
        let output = Source()
        output.Line("import System")
        output.Line("import System.Collections.Generic\n")
        for table in []string{"Router", "Metadata", "ExperimentalFields"} {
            let kind = switch table {
                case "Router": "ContractRoute"
                case "Metadata": "ContractMetadata"
                default: "IReadOnlyList[string]"
            }
            let dictionary = "Dictionary[string, $kind]"
            output.Line("public shared class Contract${table}Table {")
            output.Line("    private let entries $dictionary = Create()")
            output.Line("    public func Lookup(method string) $kind? -> entries.GetValueOrDefault(method)")
            output.Line("    private func Create() $dictionary {")
            output.Line("        let result = $dictionary(StringComparer.Ordinal)")
            for leaf in methods {
                let key = Quote(leaf.Method)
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
                } else if table == "ExperimentalFields" && PartialSurface(leaf.Method) {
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
        let shape = ObjectShape(api, parameters)
        for wire, field in shape.Fields {
            if Text(field, "x-stability") == "experimental" {
                let _ = fields.Add(Quote(wire))
            }
            if wire == "callbacks" {
                for callback, spec in ObjectShape(api, field).Fields {
                    if Text(spec, "x-stability") == "experimental" {
                        let _ = fields.Add(Quote("callbacks.$callback"))
                    }
                }
            }
        }
        for node in []JsonElement{parameters, leaf.Schema} {
            let callbacks = Field(node, "callbacks")
            if callbacks.ValueKind == JsonValueKind.Object {
                for item in callbacks.EnumerateObject() {
                    if Text(item.Value, "x-stability") == "experimental" {
                        let _ = fields.Add(Quote(item.Name))
                    }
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
                output.Line("$access class $prefix${Identifier(group)}RpcProxy {")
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
            if session {
                let fields = ObjectShape(api, Field(leaf.Schema, "params")).Fields
                let copy = List[string]()
                for wire in fields.Keys {
                    let member = Identifier(wire)
                    let expression = if wire == "sessionId" { "sessionId" } else { "parameters.$member" }
                    copy.Add("$member: $expression")
                }
                output.Line("        let bound = ${leaf.ParamsName}{${string.Join(", ", copy)}}")
                value = "bound"
            }
            output.Line("        let payload = JsonSerializer.SerializeToElement($value, RpcJsonContext.Default.${leaf.ParamsName})")
            parameters = "payload"
        }
        let method = Quote(leaf.Method)
        if leaf.Notification {
            output.Line("        token.ThrowIfCancellationRequested()")
            output.Line("        transport.Notify($method, $parameters)")
            output.Line("        return Task.CompletedTask")
        } else {
            output.Line("        return ContractWire.RequestAsync(transport, $method, $parameters, RpcJsonContext.Default.${leaf.ResultName}, token)")
        }
        output.Line("    }")
    }

    internal func Handlers() string {
        let output = SdkFile()
        let helpers = List[string]()
        for group in []string{"clientSession", "clientGlobal"} {
            let session = group == "clientSession"
            let groups = SortedSet[string](StringComparer.Ordinal)
            if session {
                groups.UnionWith([]string{"providerToken", "workflow", "tasks", "sessionFs", "canvas", "documentation", "model"})
            } else {
                groups.UnionWith([]string{"host", "extensionLaunchProvider", "network", "llmInference", "installations"})
            }
            for leaf in methods {
                if leaf.Scope == group {
                    let _ = groups.Add(leaf.Path.Split('.')[0])
                }
            }
            for name in groups {
                let members = methods.Where(m -> m.Scope == group && m.Path.Split('.')[0] == name).ToArray()
                let stem = Identifier(name)
                let idArg = if session { ", sessionId string" } else { "" }
                let id = if session { "sessionId" } else { "nil" }
                output.Line("public interface I${stem}Handler {")
                if members.Length == 0 || members.Any(m -> m.Experimental) {
                    helpers.Add("    @Experimental(\"GALAXY0001\")")
                }
                helpers.Add("    public func Register$stem(transport IContractRpcTransport$idArg, handler I${stem}Handler) {")
                for leaf in members {
                    let path = if leaf.Path == name { name } else { leaf.Path.Substring(name.Length + 1) }
                    let method = Identifier(path)
                    Experimental(output, leaf.Experimental)
                    output.Line("    ${Signature(leaf, method)};")
                    let arg = if leaf.HasParams { "ContractWire.Read(raw, RpcJsonContext.Default.${leaf.ParamsName}), " } else { "" }
                    let invoke = "handler.${method}Async(${arg}token)"
                    let reply = if leaf.Notification {
                        "ContractWire.CompleteAsync($invoke)"
                    } else {
                        "ContractWire.ReplyAsync($invoke, RpcJsonContext.Default.${leaf.ResultName})"
                    }
                    helpers.Add("        transport.Register(${Quote(leaf.Method)}, $id, (raw, token) -> $reply)")
                }
                output.Line("}\n")
                helpers.Add("    }\n")
            }
        }
        output.Line("public shared class ClientRpcHandlers {")
        for line in helpers {
            output.Line(line)
        }
        output.Line("}")
        return output.Finish()
    }
}

func Flag(access JsonElement, name string) string -> if Field(access, name).ValueKind == JsonValueKind.True { "true" } else { "false" }

func PartialSurface(method string) bool {
    return method == "connect" || method == "session.create" || method == "session.resume" || method == "session.send"
}

func SdkFile() Source {
    let output = Source()
    output.Line("import System.Diagnostics.CodeAnalysis")
    output.Line("import System.Text.Json")
    output.Line("import System.Threading")
    output.Line("import System.Threading.Tasks\n")
    return output
}

func Signature(leaf RpcLeaf, name string) string {
    let arg = if leaf.HasParams { "parameters ${leaf.ParamsName}, " } else { "" }
    let result = if leaf.Notification { "Task" } else { "Task[${leaf.ResultName}]" }
    return "func ${name}Async(${arg}token CancellationToken) $result"
}

func Experimental(output Source, experimental bool) {
    if experimental {
        output.Line("    @Experimental(\"GALAXY0001\")")
    }
}
