package Galaxy.Tools.SchemaGen

import System
import System.IO
import System.Linq
import System.Text
import System.Text.Json

internal shared class NativeRouterEmitter {
    internal func Emit(methods []RpcLeaf) string {
        using let stream = typeof(NativeRouterEmitter).Assembly.GetManifestResourceStream("NativeRouteSupport.gs")!!
        using let reader = StreamReader(stream)
        let output = StringBuilder(reader.ReadToEnd().ReplaceLineEndings("\n"))
        let _ = output.Append("\npublic shared class NativeRouterTable {\n")
        let _ = output.Append("    public let All IReadOnlyList[NativeContractRoute] = Array.AsReadOnly([]NativeContractRoute{\n")
        for leaf in methods {
            let schema = leaf.Schema
            let access = Field(schema, "access")
            let flags = "ContractAccess(${Flag(access, "localAuthority")}, ${Flag(access, "noExtension")}, ${Flag(access, "ownerOnly")})"
            let implementation = Text(schema, "implName")
            let overrideLiteral = if implementation == "" { "nil" } else { Quote(implementation) }
            let declaresParams = Bool(leaf.HasParams)
            let _ = output.Append("        NativeContractRoute(${Quote(leaf.Method)}, ${Quote(leaf.Scope)}, ${Quote(leaf.Path)}, $declaresParams, $overrideLiteral, $flags, ${Quote(Text(schema, "stability"))}, ${Quote(Text(schema, "feature"))}, ${Quote(leaf.Visibility)}, ${Bool(leaf.Handling == "engine")}),\n")
        }
        let _ = output.Append("    })\n\n")
        let _ = output.Append("    public let RequiredCore IReadOnlyList[(bool, string)] = Array.AsReadOnly([](bool, string){\n")
        for entry in ProtocolV1.StableSurfaces.OrderBy(entry -> entry.Key.Item2, StringComparer.Ordinal).ThenBy(entry -> entry.Key.Item1) {
            if entry.Value.Feature == "core" {
                let (direction, method) = entry.Key
                let _ = output.Append("        (${Bool(direction == RpcDirection.Incoming)}, ${Quote(method)}),\n")
            }
        }
        let _ = output.Append("    })\n\n")
        let _ = output.Append("    public let InProcessOnly IReadOnlyList[string] = Array.AsReadOnly([]string{\n")
        for method in ProtocolV1.InProcessOnly {
            let _ = output.Append("        ${Quote(method)},\n")
        }
        let _ = output.Append("    })\n}\n")
        return output.ToString()
    }

    private func Flag(schema JsonElement, name string) string -> Bool(Field(schema, name).ValueKind == JsonValueKind.True)

    private func Bool(value bool) string -> if value { "true" } else { "false" }
}
