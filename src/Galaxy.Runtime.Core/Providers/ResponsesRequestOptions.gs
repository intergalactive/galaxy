package Galaxy.Runtime.Core.Providers

import System.Text.Json
import System.Text.Json.Nodes

internal shared class ResponsesRequestOptions {
    internal func Apply(wire JsonElement, client string?, capabilities ModelClientCapabilities,
                        verbosity string?, hostedWebSearch bool) JsonElement {
        if client is not (ClientKind.Responses or ClientKind.WebSocketResponses) { return wire }
        let text = capabilities.ResponsesText(verbosity)
        let search = hostedWebSearch && capabilities.AllowsHostedWebSearch(client)
        if text == nil && !search { return wire }
        let body = JsonNode.Parse(wire.GetRawText())!!.AsObject()
        if let options = text {
            let current = body["text"] as JsonObject ?? JsonObject()
            for item in options.EnumerateObject() {
                if !current.ContainsKey(item.Name) || (item.Name == "verbosity" && verbosity != nil) {
                    current[item.Name] = JsonNode.Parse(item.Value.GetRawText())
                }
            }
            if body["text"] is not JsonObject { body["text"] = current }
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
