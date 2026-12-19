package Galaxy.Tools.SchemaGen

import System
import System.Collections.Generic
import System.Linq
import System.Text.Json

internal class ApiRules {
    private let api JsonElement
    private let errors List[string]
    private let schemas SchemaRules
    private let document ApiPosition
    private let pending List[Action] = List[Action]()
    private let seen HashSet[(RpcDirection, string)] = HashSet[(RpcDirection, string)]()

    internal init(api JsonElement, errors List[string], schemas SchemaRules, rootPath string) {
        this.api = api
        this.errors = errors
        this.schemas = schemas
        this.document = ApiPosition(rootPath, rootPath)
    }

    internal func Check() {
        let rootPath = document.Path
        schemas.Check(api, rootPath, document)
        for group in []string{"server", "session", "clientSession", "clientGlobal", "definitions"} {
            if !api.TryGetProperty(group, out let node) || node.ValueKind != JsonValueKind.Object {
                errors.Add("SG005 $rootPath/$group: required API group must be an object.")
            } else if group != "definitions" {
                let direction = ProtocolV1.Direction(group)
                Walk(node, "$rootPath/$group", group, "", direction)
            }
        }
        // Resolve only after all schema positions, including later API leaves, are indexed.
        schemas.Api.CheckLocalTargets(errors)
        for check in pending {
            check()
        }
    }

    private func Walk(node JsonElement, path string, group string, prefix string, direction RpcDirection) {
        for entry in node.EnumerateObject() {
            let name = entry.Name
            let here = "$path/${SchemaRules.Escape(name)}"
            let child = entry.Value
            if !HasValidSegments(name) || child.ValueKind != JsonValueKind.Object {
                errors.Add("SG005 $here: expected a named API namespace or leaf object.")
                continue
            }
            let dotted = prefix + name
            if !IsLeaf(child) {
                Walk(child, here, group, "$dotted.", direction)
                continue
            }
            let method = if group == "session" { "session.$dotted" } else { dotted }
            let key = (direction, method)
            if !seen.Add(key) {
                errors.Add("SG005 $here: duplicate wire method '$method' in this direction.")
            }
            CheckLeaf(child, here, group, dotted, key)
        }
    }

    private func HasValidSegments(name string) bool {
        if string.IsNullOrWhiteSpace(name) {
            return false
        }
        for segment in name.Split('.') {
            if string.IsNullOrWhiteSpace(segment) {
                return false
            }
        }
        return true
    }

    private func IsLeaf(node JsonElement) bool {
        if node.GetPropertyCount() == 0 {
            return true
        }
        // Metadata includes scalar strings; a namespace may have methods named "params" or "result".
        for field in node.EnumerateObject() {
            if field.Value.ValueKind != JsonValueKind.Object {
                return true
            }
        }
        return false
    }

    private func Text(node JsonElement, key string) string {
        if node.TryGetProperty(key, out let field) && field.ValueKind == JsonValueKind.String {
            return field.GetString()!!
        }
        return ""
    }

    private func CheckLeaf(leaf JsonElement, path string, group string, dotted string, key (RpcDirection, string)) {
        let (direction, method) = key
        if ProtocolV1.InProcessOnly.Contains(method, StringComparer.Ordinal) {
            errors.Add("SG005 $path: in-process-only method '$method' cannot be a wire leaf.")
        }
        for field in leaf.EnumerateObject() {
            let known = switch field.Name {
                case "rpcMethod" or "description" or "params" or "result" or "stability" or "feature" or
                     "notification" or "visibility" or "handling" or "access" or "implName" or "deprecated" or "x-deprecated-since" or
                     "x-feature" or "x-secret" or "x-extensible-enum" or "x-stability": true
                default: false
            }
            if !known || (field.Value.ValueKind == JsonValueKind.Object && field.Value.TryGetProperty("rpcMethod", out _)) {
                errors.Add("SG005 $path/${SchemaRules.Escape(field.Name)}: unexpected leaf field; use a separate dotted key for nested methods.")
            } else if field.Name == "x-deprecated-since" && !GenerationProfile.IsDeprecationDate(field.Value) {
                errors.Add("SG005 $path/x-deprecated-since: expected a date in yyyy-MM-dd form.")
            }
        }
        let rpcMethod = Text(leaf, "rpcMethod")
        if leaf.TryGetProperty("implName", out _) && string.IsNullOrWhiteSpace(Text(leaf, "implName")) {
            errors.Add("SG005 $path/implName: expected a non-empty implementation name.")
        }
        if string.IsNullOrWhiteSpace(rpcMethod) {
            errors.Add("SG006 $path/rpcMethod: required non-empty string.")
        } else if rpcMethod != method {
            errors.Add("SG007 $path/rpcMethod: expected '$method', found '$rpcMethod'.")
        }
        if string.IsNullOrWhiteSpace(Text(leaf, "description")) {
            errors.Add("SG008 $path/description: required non-empty string.")
        }

        let stable = ProtocolV1.StableSurfaces.TryGetValue(key, out let surface)
        let expected = if stable { surface.Feature } else { ProtocolV1.Namespace(group, dotted) }
        let _ = schemas.KnownFeatures.Add(expected)
        let stability = Text(leaf, "stability")
        if stability != "stable" && stability != "experimental" {
            errors.Add("SG009 $path/stability: expected 'stable' or 'experimental'.")
        } else if stable != (stability == "stable") {
            let required = if stable { "stable" } else { "experimental" }
            errors.Add("SG017 $path/stability: '$method' must be '$required' in protocol v1.")
        }
        let feature = Text(leaf, "feature")
        if string.IsNullOrWhiteSpace(feature) {
            errors.Add("SG010 $path/feature: required non-empty string.")
        } else if feature != expected {
            errors.Add("SG015 $path/feature: expected '$expected' for '$method'.")
        }

        let sessionScoped = group == "session" || group == "clientSession"
        let experimental = stability == "experimental"
        if leaf.TryGetProperty("params", out let parameters) {
            CheckSchema(parameters, "$path/params", experimental)
        }
        let paramMembers = surface?.Parameters
        if sessionScoped || paramMembers != nil {
            pending.Add(() -> ApiShape(schemas.Api, errors, method, paramMembers).Check(parameters, "$path/params", sessionScoped))
        }
        let hasResult = leaf.TryGetProperty("result", out let result)
        if hasResult {
            CheckSchema(result, "$path/result", experimental)
            if let resultMembers = surface?.Result {
                pending.Add(() -> ApiShape(schemas.Api, errors, method, resultMembers).Check(result, "$path/result", false))
            }
        }
        let hasFlag = leaf.TryGetProperty("notification", out let flag)
        let notification = flag.ValueKind == JsonValueKind.True
        if (hasFlag && !SchemaRules.IsBoolean(flag)) ||
           (notification && (hasResult || ProtocolV1.IsKnownRequest(key))) ||
           (!notification && (ProtocolV1.Notifications.Contains(key) || !hasResult)) {
            errors.Add("SG012 $path: notifications require 'notification: true' and no result; requests require a result.")
        }

        if leaf.TryGetProperty("visibility", out _) {
            let visibility = Text(leaf, "visibility")
            if visibility != "public" && !(visibility == "internal" && stability == "experimental") {
                errors.Add("SG013 $path/visibility: expected 'public', or 'internal' on an experimental leaf.")
            }
        }
        if leaf.TryGetProperty("handling", out _) &&
           (Text(leaf, "handling") != "engine" || !ProtocolV1.AllowsEngine(group, key)) {
            errors.Add("SG014 $path/handling: only 'engine' on an engine-handled surface is allowed.")
        }
        if leaf.TryGetProperty("access", out let access) {
            CheckAccess(access, "$path/access")
        }
        if direction == RpcDirection.Incoming &&
           (method is "session.ui.handleHumanAskUser" or "session.ui.handleHumanUserInput" or "session.ui.handleHumanExitPlanMode") &&
           (access.ValueKind == JsonValueKind.Undefined ||
            (access.ValueKind == JsonValueKind.Object && (!access.TryGetProperty("ownerOnly", out let ownerOnly) ||
             ownerOnly.ValueKind == JsonValueKind.False))) {
            errors.Add("SG018 $path/access/ownerOnly: '$method' requires ownerOnly: true.")
        }
        schemas.CheckAnnotations(leaf, path, experimental)
    }

    private func CheckSchema(node JsonElement, path string, experimental bool) {
        schemas.Check(node, path, document)
        schemas.Api.AddContractRoot(path)
        if experimental {
            pending.Add(() -> schemas.Api.CheckExperimental(node, path, errors))
        }
    }

    private func CheckAccess(access JsonElement, path string) {
        if access.ValueKind != JsonValueKind.Object {
            errors.Add("SG018 $path: expected an object.")
            return
        }
        for item in access.EnumerateObject() {
            let name = item.Name
            if (name != "localAuthority" && name != "noExtension" && name != "ownerOnly") ||
               !SchemaRules.IsBoolean(item.Value) {
                errors.Add("SG018 $path/${SchemaRules.Escape(name)}: expected boolean localAuthority, noExtension or ownerOnly.")
            }
        }
    }
}
