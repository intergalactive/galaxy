package Galaxy.Conformance.Peer

import Galaxy.Contracts
import Galaxy.Conformance.Patterns
import Json.Schema
import System
import System.Collections.Generic
import System.IO
import System.Text.Json

public enum FrameKind {
    Request,
    Notification,
    Response
}

public class MethodContract {
    public let Method string
    public let Group string
    public let IsNotification bool
    public let HasParams bool
    public let ParamsSchema JsonSchema?
    public let ResultSchema JsonSchema?
    public let ResultRequiresObject bool

    public init(
        method string,
        group string,
        isNotification bool,
        hasParams bool,
        paramsSchema JsonSchema?,
        resultSchema JsonSchema?,
        resultRequiresObject bool
    ) {
        Method = method
        Group = group
        IsNotification = isNotification
        HasParams = hasParams
        ParamsSchema = paramsSchema
        ResultSchema = resultSchema
        ResultRequiresObject = resultRequiresObject
    }
}

public class ApiSchemaValidator {
    private let clientToPeer Dictionary[string, MethodContract] = Dictionary[string, MethodContract](StringComparer.Ordinal)
    private let peerToClient Dictionary[string, MethodContract] = Dictionary[string, MethodContract](StringComparer.Ordinal)
    private let errorSchema JsonSchema
    private let requestIdSchema JsonSchema
    private let buildOptions BuildOptions = BuildOptions{SchemaRegistry: SchemaRegistry(), Dialect: Dialect.Draft201909}
    private let schemaRoot JsonSchema
    private let emptyObject JsonElement = PeerJson.Parse("{}")

    public convenience init(apiSchema JsonElement) { init(apiSchema, default(JsonElement), default(JsonElement)) }

    private init(apiSchema JsonElement, sessionEvents JsonElement, diagnostics JsonElement) {
        let apiUri = Uri("https://contracts.invalid/api.schema.json")
        for (file, document) in [](string, JsonElement){
            ("session-events.schema.json", sessionEvents), ("lifecycle-diagnostics.schema.json", diagnostics)
        } {
            if document.ValueKind == JsonValueKind.Object {
                let uri = Uri(apiUri, file)
                buildOptions.SchemaRegistry.Register(JsonElementBaseDocument(document, uri))
            }
        }
        schemaRoot = JsonSchema.Build(apiSchema, buildOptions, apiUri)
        let definitions = if apiSchema.TryGetProperty("definitions", out let d) && d.ValueKind == JsonValueKind.Object {
            d
        } else { JsonElement() }

        errorSchema = if definitions.ValueKind == JsonValueKind.Object && definitions.TryGetProperty("JsonRpcError", out _) {
            SelectSchema("/definitions/JsonRpcError")
        } else {
            JsonSchema.FromText("{\"type\":\"object\",\"required\":[\"code\",\"message\"],\"additionalProperties\":false," +
                "\"properties\":{\"code\":{\"type\":\"integer\"},\"message\":{\"type\":\"string\"},\"data\":{}}}", buildOptions)
        }
        requestIdSchema = if definitions.ValueKind == JsonValueKind.Object && definitions.TryGetProperty("RequestId", out _) {
            SelectSchema("/definitions/RequestId")
        } else {
            JsonSchema.FromText("{\"type\":[\"string\",\"integer\"]}", buildOptions)
        }

        LoadGroup(apiSchema, "server", clientToPeer)
        LoadGroup(apiSchema, "session", clientToPeer)
        LoadGroup(apiSchema, "clientSession", peerToClient)
        LoadGroup(apiSchema, "clientGlobal", peerToClient)
    }

    shared {
        public func FromEmbeddedBundle() ApiSchemaValidator {
            let bundle = PeerJson.ParseBytes(ContractSchemaBundle.GetBundleBytes())
            return FromBundleElement(bundle)
        }

        public func FromBundlePath(path string) ApiSchemaValidator {
            var file = path
            if Directory.Exists(path) {
                let candidateBundle = Path.Combine(path, "bundle.json")
                let candidateApi = Path.Combine(path, "api.schema.json")
                if File.Exists(candidateBundle) {
                    file = candidateBundle
                } else if File.Exists(candidateApi) {
                    return FromBundleElement(PeerJson.ParseBytes(File.ReadAllBytes(candidateApi)), path)
                } else {
                    throw FileNotFoundException("No bundle.json or api.schema.json found in '$path'.")
                }
            }
            let root = PeerJson.ParseBytes(File.ReadAllBytes(file))
            return FromBundleElement(root)
        }

        public func FromBundleElement(root JsonElement) ApiSchemaValidator -> FromBundleElement(root, nil)

        private func FromBundleElement(root JsonElement, rawDirectory string?) ApiSchemaValidator {
            if root.ValueKind != JsonValueKind.Object {
                throw InvalidDataException("Schema bundle must be a JSON object.")
            }
            if root.TryGetProperty("api", out let api) && api.ValueKind == JsonValueKind.Object {
                let _ = root.TryGetProperty("sessionEvents", out let events)
                let _ = root.TryGetProperty("lifecycleDiagnostics", out let diagnostics)
                return ApiSchemaValidator(api, events, diagnostics)
            }
            if root.TryGetProperty("server", out _) && root.TryGetProperty("session", out _) &&
               root.TryGetProperty("clientSession", out _) && root.TryGetProperty("clientGlobal", out _) {
                if rawDirectory != nil {
                    return ApiSchemaValidator(root, ReadSibling(rawDirectory, "session-events.schema.json"),
                        ReadSibling(rawDirectory, "lifecycle-diagnostics.schema.json"))
                }
                return ApiSchemaValidator(root)
            }
            throw InvalidDataException("Schema bundle does not contain an 'api' schema object.")
        }

        private func ReadSibling(directory string, file string) JsonElement {
            let path = Path.Combine(directory, file)
            return if File.Exists(path) { PeerJson.ParseBytes(File.ReadAllBytes(path)) } else { default(JsonElement) }
        }

        public func RequestIdKey(id JsonElement) string {
            if id.ValueKind == JsonValueKind.String {
                return "s:" + id.GetString()!!
            }
            if ExactJsonNumber.TryGetIntegerKey(id, out let integer) {
                return "n:" + integer
            }
            throw InvalidDataException("invalid JSON-RPC request id kind '${id.ValueKind}'")
        }
    }

    public func HasClientToPeerMethod(method string) bool -> clientToPeer.ContainsKey(method)

    public func HasPeerToClientMethod(method string) bool -> peerToClient.ContainsKey(method)

    public func ValidateClientToPeer(frame JsonElement, pendingPeerRequests Dictionary[string, string]) FrameKind {
        let kind = ClassifyEnvelope(frame, "client->peer")
        switch kind {
            case FrameKind.Request {
                let method = frame.GetProperty("method").GetString()!!
                if method == "$$/cancelRequest" {
                    throw InvalidDataException("client->peer: '$$/cancelRequest' must be a notification without an id")
                }
                if !clientToPeer.TryGetValue(method, out let contract) {
                    throw InvalidDataException("client->peer: unknown method '$method'")
                }
                if contract.IsNotification {
                    throw InvalidDataException("client->peer: notification method '$method' must not include an id")
                }
                ValidateParams(frame, contract, "client->peer")
                return FrameKind.Request
            }
            case FrameKind.Notification {
                let method = frame.GetProperty("method").GetString()!!
                if method == "$$/cancelRequest" {
                    ValidateCancelParams(frame, "client->peer")
                    return FrameKind.Notification
                }
                if !clientToPeer.TryGetValue(method, out let contract) {
                    throw InvalidDataException("client->peer: unknown notification method '$method'")
                }
                if !contract.IsNotification {
                    throw InvalidDataException("client->peer: request method '$method' requires an id")
                }
                ValidateParams(frame, contract, "client->peer")
                return FrameKind.Notification
            }
            default {
                let id = frame.GetProperty("id")
                if id.ValueKind == JsonValueKind.Null {
                    throw InvalidDataException("client->peer: response id cannot be null for a correlated request")
                }
                let key = RequestIdKey(id)
                if !pendingPeerRequests.TryGetValue(key, out let method) {
                    throw InvalidDataException("client->peer: response id '${id.GetRawText()}' does not match any pending peer request")
                }
                let contract = peerToClient[method]
                ValidateResponseBody(frame, contract, "client->peer")
                return FrameKind.Response
            }
        }
    }

    public func ValidatePeerToClient(frame JsonElement, replyMethod string?) FrameKind {
        let kind = ClassifyEnvelope(frame, "peer->client")
        switch kind {
            case FrameKind.Request {
                let method = frame.GetProperty("method").GetString()!!
                if method == "$$/cancelRequest" {
                    throw InvalidDataException("peer->client: '$$/cancelRequest' must be a notification without an id")
                }
                if !peerToClient.TryGetValue(method, out let contract) {
                    throw InvalidDataException("peer->client: unknown method '$method'")
                }
                if contract.IsNotification {
                    throw InvalidDataException("peer->client: notification method '$method' must not include an id")
                }
                ValidateParams(frame, contract, "peer->client")
                return FrameKind.Request
            }
            case FrameKind.Notification {
                let method = frame.GetProperty("method").GetString()!!
                if method == "$$/cancelRequest" {
                    ValidateCancelParams(frame, "peer->client")
                    return FrameKind.Notification
                }
                if !peerToClient.TryGetValue(method, out let contract) {
                    throw InvalidDataException("peer->client: unknown notification method '$method'")
                }
                if !contract.IsNotification {
                    throw InvalidDataException("peer->client: request method '$method' requires an id (specify 'as' in send)")
                }
                ValidateParams(frame, contract, "peer->client")
                return FrameKind.Notification
            }
            default {
                guard let method = replyMethod else {
                    throw InvalidDataException("peer->client: reply has no associated client request method")
                }
                if !clientToPeer.TryGetValue(method, out let contract) {
                    throw InvalidDataException("peer->client: unknown reply method '$method'")
                }
                ValidateResponseBody(frame, contract, "peer->client")
                return FrameKind.Response
            }
        }
    }

    private func ClassifyEnvelope(frame JsonElement, direction string) FrameKind {
        if frame.ValueKind != JsonValueKind.Object {
            throw InvalidDataException("$direction: JSON-RPC frame must be an object, got ${frame.ValueKind}")
        }
        if !frame.TryGetProperty("jsonrpc", out let version) ||
           version.ValueKind != JsonValueKind.String ||
           version.GetString() != "2.0" {
            throw InvalidDataException("$direction: JSON-RPC frame must declare jsonrpc '2.0'")
        }
        for prop in frame.EnumerateObject() {
            switch prop.Name {
                case "jsonrpc" or "id" or "method" or "params" or "result" or "error" { }
                default {
                    throw InvalidDataException("$direction: unknown JSON-RPC envelope property '${prop.Name}'")
                }
            }
        }

        let hasMethod = frame.TryGetProperty("method", out let methodEl)
        let hasId = frame.TryGetProperty("id", out let idEl)
        let hasParams = frame.TryGetProperty("params", out _)
        let hasResult = frame.TryGetProperty("result", out _)
        let hasError = frame.TryGetProperty("error", out _)

        if hasMethod {
            if methodEl.ValueKind != JsonValueKind.String || string.IsNullOrWhiteSpace(methodEl.GetString()) {
                throw InvalidDataException("$direction: 'method' must be a non-empty string")
            }
            if hasResult || hasError {
                throw InvalidDataException("$direction: request/notification cannot include 'result' or 'error'")
            }
            if hasId {
                ValidateRequestId(idEl, "$direction: request id")
                return FrameKind.Request
            }
            return FrameKind.Notification
        }

        if hasParams {
            throw InvalidDataException("$direction: response cannot include 'params'")
        }
        if !hasId {
            throw InvalidDataException("$direction: response requires 'id'")
        }
        if idEl.ValueKind != JsonValueKind.Null {
            ValidateRequestId(idEl, "$direction: response id")
        }
        if hasResult == hasError {
            throw InvalidDataException("$direction: response must contain exactly one of 'result' or 'error'")
        }
        return FrameKind.Response
    }

    private func ValidateRequestId(id JsonElement, label string) {
        if id.ValueKind == JsonValueKind.Number {
            if !ExactJsonNumber.IsInteger(id) {
                throw InvalidDataException("$label: numeric id must be an integer, got '${id.GetRawText()}'")
            }
        } else if id.ValueKind != JsonValueKind.String {
            throw InvalidDataException("$label: id must be a string or integer, got ${id.ValueKind}")
        }
        Evaluate(requestIdSchema, id, label)
    }

    private func ValidateCancelParams(frame JsonElement, direction string) {
        if !frame.TryGetProperty("params", out let parameters) || parameters.ValueKind != JsonValueKind.Object {
            throw InvalidDataException("$direction: '$$/cancelRequest' requires an object params with 'id'")
        }
        if !parameters.TryGetProperty("id", out let cancelId) {
            throw InvalidDataException("$direction: '$$/cancelRequest' params must contain 'id'")
        }
        for prop in parameters.EnumerateObject() {
            if prop.Name != "id" {
                throw InvalidDataException("$direction: '$$/cancelRequest' params has unexpected property '${prop.Name}'")
            }
        }
        ValidateRequestId(cancelId, "$direction: '$$/cancelRequest' params.id")
    }

    private func ValidateParams(frame JsonElement, contract MethodContract, direction string) {
        let hasParams = frame.TryGetProperty("params", out let parameters)
        if !contract.HasParams {
            if !hasParams || parameters.ValueKind == JsonValueKind.Null {
                return
            }
            if parameters.ValueKind == JsonValueKind.Object && parameters.GetPropertyCount() == 0 {
                return
            }
            throw InvalidDataException("$direction: method '${contract.Method}' declares no params")
        }

        var candidate = emptyObject
        if hasParams && parameters.ValueKind != JsonValueKind.Null {
            if parameters.ValueKind != JsonValueKind.Object {
                throw InvalidDataException("$direction: method '${contract.Method}' params must be an object, got ${parameters.ValueKind}")
            }
            candidate = parameters
        }
        if let schema = contract.ParamsSchema {
            Evaluate(schema, candidate, "$direction: method '${contract.Method}' params")
        }
    }

    private func ValidateResponseBody(frame JsonElement, contract MethodContract, direction string) {
        if frame.TryGetProperty("error", out let errorEl) {
            if errorEl.ValueKind != JsonValueKind.Object {
                throw InvalidDataException("$direction: response error must be an object")
            }
            for prop in errorEl.EnumerateObject() {
                if prop.Name != "code" && prop.Name != "message" && prop.Name != "data" {
                    throw InvalidDataException("$direction: response error has unknown property '${prop.Name}'")
                }
            }
            if errorEl.TryGetProperty("code", out let code) && !ExactJsonNumber.IsInteger(code) {
                throw InvalidDataException("$direction: response error failed schema validation: error code must be an integer")
            }
            Evaluate(errorSchema, errorEl, "$direction: response error")
            return
        }

        let resultEl = frame.GetProperty("result")
        if contract.IsNotification {
            throw InvalidDataException("$direction: notification method '${contract.Method}' cannot have a response")
        }
        if contract.ResultRequiresObject && resultEl.ValueKind != JsonValueKind.Object {
            throw InvalidDataException("$direction: method '${contract.Method}' result must be an object, got ${resultEl.ValueKind}")
        }
        if let schema = contract.ResultSchema {
            Evaluate(schema, resultEl, "$direction: method '${contract.Method}' result")
        }
    }

    private func Evaluate(schema JsonSchema, instance JsonElement, label string) {
        let input = ConformanceJson.WithCanonicalIntegers(instance, PeerJson.MaxJsonDepth)
        let result = schema.Evaluate(input, EvaluationOptions{OutputFormat: OutputFormat.List})
        if !result.IsValid {
            let messages = List[string]()
            for finding in result.Details ?? List[EvaluationResults]() {
                if !finding.IsValid && finding.Errors != nil {
                    for keyword, message in finding.Errors!! {
                        messages.Add("${finding.InstanceLocation} [$keyword] $message")
                    }
                }
            }
            let summary = if messages.Count > 0 { string.Join("; ", messages) } else { "schema constraint violated" }
            throw InvalidDataException("$label failed schema validation: $summary")
        }
    }

    private func LoadGroup(
        apiSchema JsonElement,
        group string,
        target Dictionary[string, MethodContract]
    ) {
        if !apiSchema.TryGetProperty(group, out let node) || node.ValueKind != JsonValueKind.Object {
            return
        }
        WalkGroup(node, group, "", "/$group", target)
    }

    private func WalkGroup(
        node JsonElement,
        group string,
        prefix string,
        pointer string,
        target Dictionary[string, MethodContract]
    ) {
        for entry in node.EnumerateObject() {
            let child = entry.Value
            if child.ValueKind != JsonValueKind.Object {
                continue
            }
            let dotted = prefix + entry.Name
            let entryPointer = pointer + "/" + Uri.EscapeDataString(entry.Name.Replace("~", "~0").Replace("/", "~1"))
            if !IsLeaf(child) {
                WalkGroup(child, group, "$dotted.", entryPointer, target)
                continue
            }
            let method = if child.TryGetProperty("rpcMethod", out let rpcEl) && rpcEl.ValueKind == JsonValueKind.String {
                rpcEl.GetString()!!
            } else if group == "session" {
                "session.$dotted"
            } else {
                dotted
            }
            let isNotification = child.TryGetProperty("notification", out let notifEl) && notifEl.ValueKind == JsonValueKind.True
            let hasParams = child.TryGetProperty("params", out _)
            let paramsSchema JsonSchema? = if hasParams { SelectSchema("$entryPointer/params") } else { nil }
            let hasResult = child.TryGetProperty("result", out let resultEl)
            let resultSchema JsonSchema? = if hasResult { SelectSchema("$entryPointer/result") } else { nil }
            let resultRequiresObject = hasResult && IsImplicitObjectSchema(resultEl)
            target[method] = MethodContract(method, group, isNotification, hasParams, paramsSchema, resultSchema, resultRequiresObject)
        }
    }

    private func IsLeaf(node JsonElement) bool {
        if node.GetPropertyCount() == 0 {
            return true
        }
        for field in node.EnumerateObject() {
            if field.Value.ValueKind != JsonValueKind.Object {
                return true
            }
        }
        return false
    }

    private func IsImplicitObjectSchema(schema JsonElement) bool {
        if schema.ValueKind != JsonValueKind.Object {
            return false
        }
        if schema.TryGetProperty("type", out _) ||
           schema.TryGetProperty("$$ref", out _) ||
           schema.TryGetProperty("oneOf", out _) ||
           schema.TryGetProperty("anyOf", out _) ||
           schema.TryGetProperty("allOf", out _) ||
           schema.TryGetProperty("const", out _) ||
           schema.TryGetProperty("enum", out _) {
            return false
        }
        return schema.TryGetProperty("properties", out _) ||
               schema.TryGetProperty("required", out _) ||
               schema.TryGetProperty("additionalProperties", out _)
    }

    private func SelectSchema(pointer string) JsonSchema {
        return JsonSchemaBuilder().Ref(Uri(schemaRoot.BaseUri, "#$pointer")).Build(buildOptions)
    }

}
