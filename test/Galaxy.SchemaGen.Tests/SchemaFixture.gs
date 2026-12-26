package Galaxy.SchemaGen.Tests

import Galaxy.Testing.Common
import Galaxy.Tools.SchemaGen
import System
import System.IO
import System.Text.Json.Nodes
import Xunit

internal class SchemaFixture : IDisposable {
    private let temp TestTempDirectory = TestTempDirectory("schema")
    internal prop Dir string -> temp.Path
    internal var Api JsonObject

    shared {
        internal const MinimalApi string = "{\"$$schema\":\"https://json-schema.org/draft/2019-09/schema\"," +
            "\"server\":{},\"session\":{},\"clientSession\":{},\"clientGlobal\":{},\"definitions\":{}}"
    }

    internal init(preserveProductionApi bool = false, sourceDirectory string? = nil) {
        let source = sourceDirectory ?? Path.Combine(RepoPaths.FindRepoRoot(), "schema")
        for file in []string{"api.schema.json", "session-events.schema.json", "lifecycle-diagnostics.schema.json", "protocol-version.json"} {
            File.Copy(Path.Combine(source, file), temp.ChildPath(file))
        }
        Api = JsonNode.Parse(File.ReadAllText(temp.ChildPath("api.schema.json")))!!.AsObject()
        if !preserveProductionApi {
            // These isolated fixtures can replace the event schema entirely.
            let _ = Api["clientSession"]!!.AsObject().Remove("session.event")
            Save()
        }
    }

    internal func Leaf(group string, name string, method string, stability string, feature string) JsonObject {
        let parameters = if group == "session" || group == "clientSession" {
            "{\"type\":\"object\",\"properties\":{\"sessionId\":{\"type\":\"string\"}}}"
        } else {
            "{\"type\":\"object\"}"
        }
        let leaf = JsonNode.Parse(
            "{\"rpcMethod\":\"$method\",\"description\":\"Sample\",\"stability\":\"$stability\"," +
            "\"feature\":\"$feature\",\"params\":$parameters,\"result\":{\"type\":\"object\"}}"
        )!!.AsObject()
        Api[group]!!.AsObject()[name] = leaf
        return leaf
    }

    internal func Save() {
        File.WriteAllText(temp.ChildPath("api.schema.json"), Api.ToJsonString())
    }

    internal func UseMinimalApi() {
        Api = JsonNode.Parse(MinimalApi)!!.AsObject()
        Save()
    }

    internal func Reject(rule string, location string) {
        Save()
        let errors = ProtocolErrors()
        Assert.Single(errors)
        Assert.StartsWith("$rule ", errors[0], StringComparison.Ordinal)
        Assert.Contains(location, errors[0], StringComparison.Ordinal)
    }

    internal func ProtocolErrors() []string {
        let inputs = SchemaInputs(Dir)
        inputs.CheckEvents()
        return inputs.Errors.ToArray()
    }

    public func Dispose() {
        temp.Dispose()
    }
}
