package Galaxy.Runtime.Core.Providers

import System.Text.Json
import System.Text.Json.Nodes

internal shared class ResponsesRequestOptions {
    internal func Apply(wire JsonElement, client string?, capabilities ModelClientCapabilities,
                        verbosity string?, hostedWebSearch bool) JsonElement {
        if client is not (ClientKind.Responses or ClientKind.WebSocketResponses) { return wire }
        let profileText = capabilities.ResponsesTextOptions
        let search = hostedWebSearch && capabilities.AllowsHostedWebSearch(client)
        if profileText == nil && verbosity == nil && !search { return wire }
        let body = JsonNode.Parse(wire.GetRawText())!!.AsObject()
        if profileText != nil || verbosity != nil {
            let text = if let options = profileText { JsonNode.Parse(options.GetRawText())!!.AsObject() }
                       else { JsonObject() }
            if body["text"] is JsonObject {
                for item in body["text"]!!.AsObject() {
                    if !text.ContainsKey(item.Key) || item.Key == "format" {
                        text[item.Key] = item.Value?.DeepClone()
                    }
                }
            }
            if verbosity != nil { text["verbosity"] = JsonValue.Create(verbosity) }
            body["text"] = text
        }
        if search {
            let tools = body["tools"] as JsonArray ?? JsonArray()
            var found = false
            for item in tools {
                if item is JsonObject && item["type"]?.ToJsonString() == "\"web_search\"" { found = true }
            }
            if !found { tools.Add(JsonNode.Parse("{\"type\":\"web_search\"}")) }
            if body["tools"] is not JsonArray { body["tools"] = tools }
        }
        return JsonElement.Parse(body.ToJsonString())
    }
}
