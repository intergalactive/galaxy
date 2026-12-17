package Galaxy.Conformance.Peer

import Galaxy.Contracts
import Json.Schema
import System
import System.Collections.Generic
import System.Globalization
import System.IO
import System.Text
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
    private let emptyObject JsonElement = PeerJson.Parse("{}")

    public init(apiSchema JsonElement) {
        let definitions = ExtractObjectField(apiSchema, "definitions")
        let defs = ExtractObjectField(apiSchema, "$$defs")

        errorSchema = BuildErrorSchema(definitions, defs)
        requestIdSchema = BuildRequestIdSchema(definitions, defs)

        LoadGroup(apiSchema, "server", clientToPeer, definitions, defs)
        LoadGroup(apiSchema, "session", clientToPeer, definitions, defs)
        LoadGroup(apiSchema, "clientSession", peerToClient, definitions, defs)
        LoadGroup(apiSchema, "clientGlobal", peerToClient, definitions, defs)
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
                    file = candidateApi
                } else {
                    throw FileNotFoundException("No bundle.json or api.schema.json found in '$path'.")
                }
            }
            let root = PeerJson.ParseBytes(File.ReadAllBytes(file))
            return FromBundleElement(root)
        }

        public func FromBundleElement(root JsonElement) ApiSchemaValidator {
            if root.ValueKind != JsonValueKind.Object {
                throw InvalidDataException("Schema bundle must be a JSON object.")
            }
            if root.TryGetProperty("api", out let api) && api.ValueKind == JsonValueKind.Object {
                return ApiSchemaValidator(api)
            }
            if root.TryGetProperty("server", out _) && root.TryGetProperty("session", out _) &&
               root.TryGetProperty("clientSession", out _) && root.TryGetProperty("clientGlobal", out _) {
                return ApiSchemaValidator(root)
            }
            throw InvalidDataException("Schema bundle does not contain an 'api' schema object.")
        }

        public func RequestIdKey(id JsonElement) string {
            if id.ValueKind == JsonValueKind.String {
                return "s:" + id.GetString()!!
            }
            if id.ValueKind == JsonValueKind.Number {
                if id.TryGetInt64(out let signed) {
                    return "n:" + signed.ToString(CultureInfo.InvariantCulture)
                }
                return "n:" + id.GetRawText()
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
            if !IsJsonInteger(id) {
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
        let result = schema.Evaluate(instance, EvaluationOptions{OutputFormat: OutputFormat.List})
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
        target Dictionary[string, MethodContract],
        definitions JsonElement?,
        defs JsonElement?
    ) {
        if !apiSchema.TryGetProperty(group, out let node) || node.ValueKind != JsonValueKind.Object {
            return
        }
        WalkGroup(node, group, "", target, definitions, defs)
    }

    private func WalkGroup(
        node JsonElement,
        group string,
        prefix string,
        target Dictionary[string, MethodContract],
        definitions JsonElement?,
        defs JsonElement?
    ) {
        for entry in node.EnumerateObject() {
            let child = entry.Value
            if child.ValueKind != JsonValueKind.Object {
                continue
            }
            let dotted = prefix + entry.Name
            if !IsLeaf(child) {
                WalkGroup(child, group, "$dotted.", target, definitions, defs)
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
            let hasParams = child.TryGetProperty("params", out let paramsEl)
            let paramsSchema JsonSchema? = if hasParams { BuildSubSchema(paramsEl, definitions, defs) } else { nil }
            let hasResult = child.TryGetProperty("result", out let resultEl)
            let resultSchema JsonSchema? = if hasResult { BuildSubSchema(resultEl, definitions, defs) } else { nil }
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

    private func BuildSubSchema(subschema JsonElement, definitions JsonElement?, defs JsonElement?) JsonSchema {
        using let stream = MemoryStream()
        using let writer = Utf8JsonWriter(stream, JsonWriterOptions{MaxDepth: PeerJson.MaxJsonDepth})
        writer.WriteStartObject()
        writer.WriteString("$$schema", "https://json-schema.org/draft/2019-09/schema")
        if let d = definitions {
            writer.WritePropertyName("definitions")
            d.WriteTo(writer)
        }
        if let ds = defs {
            writer.WritePropertyName("$$defs")
            ds.WriteTo(writer)
        }
        writer.WriteStartArray("allOf")
        subschema.WriteTo(writer)
        writer.WriteEndArray()
        writer.WriteEndObject()
        writer.Flush()
        return JsonSchema.Build(PeerJson.ParseBytes(stream.ToArray()))
    }

    private func BuildErrorSchema(definitions JsonElement?, defs JsonElement?) JsonSchema {
        if let d = definitions {
            if d.TryGetProperty("JsonRpcError", out let errDef) {
                return BuildSubSchema(errDef, definitions, defs)
            }
        }
        let fallback = PeerJson.Parse(
            "{\"type\":\"object\",\"required\":[\"code\",\"message\"],\"additionalProperties\":false," +
            "\"properties\":{\"code\":{\"type\":\"integer\"},\"message\":{\"type\":\"string\"},\"data\":{}}}"
        )
        return BuildSubSchema(fallback, definitions, defs)
    }

    private func BuildRequestIdSchema(definitions JsonElement?, defs JsonElement?) JsonSchema {
        if let d = definitions {
            if d.TryGetProperty("RequestId", out let idDef) {
                return BuildSubSchema(idDef, definitions, defs)
            }
        }
        let fallback = PeerJson.Parse("{\"type\":[\"string\",\"integer\"]}")
        return BuildSubSchema(fallback, definitions, defs)
    }

    private func ExtractObjectField(root JsonElement, name string) JsonElement? {
        if root.TryGetProperty(name, out let value) && value.ValueKind == JsonValueKind.Object {
            return value
        }
        return nil
    }

    private func IsJsonInteger(value JsonElement) bool {
        if value.ValueKind != JsonValueKind.Number {
            return false
        }
        let raw = value.GetRawText()
        if raw.IndexOfAny([]char{'.', 'e', 'E'}) < 0 {
            return true
        }
        if value.TryGetDecimal(out let dec) {
            return decimal.Truncate(dec) == dec
        }
        return false
    }
}
