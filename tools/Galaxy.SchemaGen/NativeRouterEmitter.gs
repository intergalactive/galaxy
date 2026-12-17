package Galaxy.Tools.SchemaGen

import System.IO
import System.Text

internal shared class NativeRouterEmitter {
    internal func Emit(methods []RpcLeaf) string {
        using let stream = typeof(NativeRouterEmitter).Assembly.GetManifestResourceStream("NativeRouteSupport.gs")!!
        using let reader = StreamReader(stream)
        let output = StringBuilder(reader.ReadToEnd().ReplaceLineEndings("\n"))
        let _ = output.Append("\npublic shared class NativeRouterTable {\n")
        let _ = output.Append("    public let All IReadOnlyList[NativeContractRoute] = Array.AsReadOnly([]NativeContractRoute{\n")
        // Provisional P02.03 projection; validate scope and metadata against
        // the combined amended generator before consuming its admission tables.
        for leaf in methods {
            let schema = leaf.Schema
            let access = Field(schema, "access")
            let flags = "NativeRouteAccess(${Flag(access, "localAuthority")}, ${Flag(access, "noExtension")}, ${Flag(access, "ownerOnly")})"
            let implementation = Text(schema, "implName")
            let overrideLiteral = if implementation == "" { "nil" } else { Quote(implementation) }
            let declaresParams = if leaf.HasParams { "true" } else { "false" }
            let _ = output.Append("        NativeContractRoute(${Quote(leaf.Method)}, ${Quote(leaf.Scope)}, $declaresParams, $overrideLiteral, $flags, ${Quote(Text(schema, "stability"))}, ${Quote(Text(schema, "feature"))}, ${Quote(leaf.Visibility)}, ${Quote(leaf.Handling)}),\n")
        }
        let _ = output.Append("    })\n}\n")
        return output.ToString()
    }

    private func Flag(schema System.Text.Json.JsonElement, name string) string {
        return if Field(schema, name).ValueKind == System.Text.Json.JsonValueKind.True { "true" } else { "false" }
    }
}
