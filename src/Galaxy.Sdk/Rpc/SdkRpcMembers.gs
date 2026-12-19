package Galaxy.Sdk

import System
import System.Text.Json

internal enum SdkRpcObjectKind { Envelope, Cancellation, Error }

internal class SdkRpcMembers {
    internal var Method JsonElement?
    internal var Id JsonElement?
    internal var Version JsonElement?
    internal var Parameters JsonElement?
    internal var Result JsonElement?
    internal var Error JsonElement?
    internal var Code JsonElement?
    internal var Message JsonElement?
    internal var Data JsonElement?

    shared {
        internal func Scan(value JsonElement, kind SdkRpcObjectKind, beforeCompare Action[JsonProperty]?) SdkRpcMembers {
            let members = SdkRpcMembers()
            for property in value.EnumerateObject() {
                try {
                    beforeCompare?.Invoke(property)
                    // Compare only supported names; do not materialize property.Name.
                    // Visiting in wire order retains the last occurrence, like TryGetProperty.
                    switch kind {
                        case SdkRpcObjectKind.Envelope {
                            if property.NameEquals("method") { members.Method = property.Value }
                            else if property.NameEquals("id") { members.Id = property.Value }
                            else if property.NameEquals("jsonrpc") { members.Version = property.Value }
                            else if property.NameEquals("params") { members.Parameters = property.Value }
                            else if property.NameEquals("result") { members.Result = property.Value }
                            else if property.NameEquals("error") { members.Error = property.Value }
                        }
                        case SdkRpcObjectKind.Cancellation {
                            if property.NameEquals("id") { members.Id = property.Value }
                        }
                        case SdkRpcObjectKind.Error {
                            if property.NameEquals("code") { members.Code = property.Value }
                            else if property.NameEquals("message") { members.Message = property.Value }
                            else if property.NameEquals("data") { members.Data = property.Value }
                        }
                    }
                } catch (ex Exception) {
                    if !(ex is InvalidOperationException || ex is JsonException) { rethrow }
                    // An unreadable name is not evidence about the later members.
                }
            }
            return members
        }
    }
}
