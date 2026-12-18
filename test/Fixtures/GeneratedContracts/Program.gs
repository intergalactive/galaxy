package GeneratedContracts

import Galaxy.Contracts
import System
import System.Collections.Generic
import System.Diagnostics
import System.Diagnostics.CodeAnalysis
import System.Linq
import System.Reflection
import System.Text.Json
import System.Text.Json.Serialization
import System.Threading
import System.Threading.Tasks

func Check(ok bool, what string) {
    if !ok {
        throw InvalidOperationException(what)
    }
}

func CheckLiteralDefaults() {
    let wire = JsonSerializer.Serialize(LiteralDefaults(), RpcJsonContext.Default.LiteralDefaults)
    Check(wire == "{\"authored\":\"fixed\",\"inherited\":\"sample\",\"nullableTag\":\"fixed\",\"tag\":\"fixed\"," +
                  "\"viaConstAlias\":\"fixed\",\"viaEnumAlias\":\"fixed\"}",
          "required literal reference defaults: $wire")
    let modeWire = "{\"mode\":\"auto\"}"
    let info = RpcJsonContext.Default.FixtureModeContainer
    let container = JsonSerializer.Deserialize(modeWire, info)
    Check(container.Mode.GetString() == "auto" && JsonSerializer.Serialize(container, info) == modeWire,
          "an unsupported object-shaped literal remains raw JSON")
}

func CheckInvoice() {
    let context = RpcJsonContext.Default
    Check(!JsonSerializer.IsReflectionEnabledByDefault && context.Options.AllowOutOfOrderMetadataProperties, "RPC options")
    let fields = "{\"signed\":9223372036854775807,\"costUsd\":0.1,\"unsigned\":18446744073709551615," +
        "\"currency\":\"future\",\"maxSessionCostUsd\":0.2,\"charge\":0.3,\"refund\":0.4,"
    let secret = "\"secret\":\"hidden-token\"}"
    for extra in []string{"", "\"limit\":null,", "\"limit\":0.5,\"note\":null,\"raw\":{\"\\ud800\":\"\\udfff\"},"} {
        let json = fields + extra + secret
        let invoice = JsonSerializer.Deserialize(json, context.Invoice)
        let cost decimal = invoice.CostUsd
        Check(cost == 0.1m && invoice.MaxSessionCostUsd == 0.2m && invoice.Charge == 0.3m && invoice.Refund == 0.4m, "money")
        Check(invoice.Signed == int64.MaxValue && invoice.Unsigned == uint64.MaxValue, "integer bounds")
        Check(invoice.Currency!!.Value == "future" && Currency.Usd == "usd", "extensible enum")
        Check(invoice.Note.ValueKind == (if extra.Contains("note") { JsonValueKind.Null } else { JsonValueKind.Undefined }), "missing vs null")
        Check(invoice.Limit.Present == (extra != ""), "optional amount presence")
        Check(if extra.Contains("0.5") { invoice.Limit.Value == 0.5m } else { invoice.Limit.Value == nil }, "nullable amount")
        Check(invoice.Secret == "hidden-token" && !invoice.ToString()!!.Contains("hidden-token"), "secret in ToString")
        Check(!typeof(Invoice).IsDefined(typeof(DebuggerDisplayAttribute), false), "unsafe DebuggerDisplay")
        Check(JsonSerializer.Serialize(invoice, context.Invoice) == json, "wire order or value changed")
    }
}

func CheckMaps() {
    let rpc = RpcJsonContext.Default
    let headers = "{\"z\":\"last\",\"a\":\"first\"}"
    let parameters = "{\"deep\":[null,9223372036854775807,{\"flag\":true}]}"
    let wire = "{\"headers\":$headers,\"parameters\":$parameters,\"extensions\":{\"x\":42},\"custom\":1,\"extra\":null}"
    let provider = JsonSerializer.Deserialize(wire, rpc.Provider)
    let typed Dictionary[string, string] = provider.Headers!!
    Check(typed["a"] == "first" && provider.Parameters.GetRawText() == parameters, "map and free-form object")
    Check(provider.AdditionalProperties["custom"].GetInt32() == 1, "extension data")
    Check(JsonSerializer.Serialize(provider, rpc.Provider) == wire, "map, extension or free-form wire order")
    let standalone = JsonSerializer.Deserialize(headers, rpc.Headers)
    Check(standalone.Value["z"] == "last" && JsonSerializer.Serialize(standalone, rpc.Headers) == headers, "named dictionary")
    let result = JsonSerializer.Deserialize(parameters, rpc.StatusGetResult)
    Check(JsonSerializer.Serialize(result, rpc.StatusGetResult) == parameters, "free-form method result")
}

func CheckNullableShapes() {
    let info = RpcJsonContext.Default.NullableOptions
    let empty = JsonSerializer.Deserialize("{}", info)
    Check(!empty.Currency.Present && !empty.Decision.Present && !empty.Numbers.Present, "absent nullable properties")
    Check(JsonSerializer.Serialize(empty, info) == "{}", "absent optional const")
    let nulls = "{\"currency\":null,\"decision\":null,\"filter\":\"*\",\"numbers\":null,\"marker\":\"included\"}"
    let explicitNull = JsonSerializer.Deserialize(nulls, info)
    Check(explicitNull.Currency.Present && explicitNull.Currency.Value == nil, "anyOf null")
    Check(explicitNull.Decision.Present && explicitNull.Decision.Value == nil, "oneOf null")
    Check(explicitNull.Numbers.Present && explicitNull.Numbers.Value == nil, "nullable array")
    Check(JsonSerializer.Serialize(explicitNull, info) == nulls, "nulls, heterogeneous string and optional const")
    let wire = "{\"currency\":\"future\",\"decision\":{\"flag\":true,\"kind\":\"next\"},\"filter\":[\"a\",\"b\"],\"numbers\":[1,null,3],\"tag\":\"abc\"}"
    let options = JsonSerializer.Deserialize(wire, info)
    Check(options.Currency.Value!!.Value == "future", "nullable enum reference")
    Check(options.Decision.Value is UnknownDecision && options.Decision.Value!!.Kind == "next", "nullable kind fallback")
    let numbers List[int64?] = options.Numbers.Value!!
    Check(numbers.Count == 3 && numbers[1] == nil && numbers[2] == 3, "nullable array item")
    Check(JsonSerializer.Serialize(options, info) == wire, "heterogeneous array and nullable references")
    let decision = JsonSerializer.Deserialize("{\"decision\":{\"kind\":\"allow\"}}", info)
    Check(decision.Decision.Value is DecisionAllow, "nullable known kind")
}

func CheckNullableProjection() {
    let rpc = RpcJsonContext.Default
    let root = JsonSerializer.Deserialize("{\"value\":5,\"shared\":\"base\"}", rpc.SharedNullable)
    let required int64 = root.Value
    Check(required == 5 && root.Shared == "base", "projected branch and enclosing fields")
    let wire = "{\"choice\":{\"value\":7,\"shared\":\"base\",\"extra\":true},\"scalar\":\"plain\"}"
    let data = JsonSerializer.Deserialize(wire, rpc.SharedNullableContainer)
    Check(data.Choice.Value!!.Shared == "base" && data.Choice.Value!!.Extra == true, "projected reference siblings")
    Check(JsonSerializer.Serialize(data, rpc.SharedNullableContainer) == wire, "nullable projection round trip")
    let nulls = "{\"choice\":null,\"scalar\":null}"
    Check(JsonSerializer.Serialize(JsonSerializer.Deserialize(nulls, rpc.SharedNullableContainer), rpc.SharedNullableContainer) == nulls,
          "nullable projection preserves explicit null")
}

func CheckScopedNulls() {
    let info = RpcJsonContext.Default.ScopedNulls
    let wire = "{\"count\":null,\"label\":null,\"items\":[1,null],\"labels\":{\"left\":null,\"right\":\"sample\"}}"
    let data = JsonSerializer.Deserialize(wire, info)
    let count int64? = data.Count
    let items List[int64?] = data.Items!!
    let labels = data.Labels!!
    Check(count == nil && data.Label.ValueKind == JsonValueKind.Null && items[1] == nil &&
          labels["left"].Value == nil && labels["right"].Value == "sample",
          "scoped nullable fields and collection members")
    Check(JsonSerializer.Serialize(data, info) == wire, "scoped null round trip")
    Check(JsonSerializer.Serialize(JsonSerializer.Deserialize("{\"count\":1}", info), info) == "{\"count\":1}",
          "absent optional nullable scalar")
}

func CheckMixedTypes() {
    let rpc = RpcJsonContext.Default
    for wire in []string{"\"text\"", "{\"value\":\"sample\",\"extra\":7}"} {
        let root = JsonSerializer.Deserialize(wire, rpc.MixedShape)
        Check(JsonSerializer.Serialize(root, rpc.MixedShape) == wire, "heterogeneous root types")
        let nested = "{\"inline\":$wire,\"alias\":$wire}"
        let value = JsonSerializer.Deserialize(nested, rpc.MixedContainer)
        Check(JsonSerializer.Serialize(value, rpc.MixedContainer) == nested, "heterogeneous field types")
        let composed = JsonSerializer.Deserialize(wire, rpc.ComposedMixed)
        Check(JsonSerializer.Serialize(composed, rpc.ComposedMixed) == wire, "heterogeneous type through root allOf")
        let nestedComposed = "{\"composed\":$wire}"
        Check(JsonSerializer.Serialize(JsonSerializer.Deserialize(nestedComposed, rpc.MixedContainer), rpc.MixedContainer) == nestedComposed,
              "heterogeneous type through nested allOf")
    }
    let narrowed = JsonSerializer.Deserialize("{\"value\":\"sample\",\"extra\":7}", rpc.NarrowedMixed)
    Check(narrowed.Value == "sample" && narrowed.Extra == 7, "object sibling narrows composed type at root")
    let narrowedField = JsonSerializer.Deserialize("{\"narrowed\":{\"value\":\"sample\"}}", rpc.MixedContainer)
    Check(narrowedField.Narrowed!!.Value == "sample", "object sibling narrows mixed field")
    let nullField = "{\"inline\":null}"
    Check(JsonSerializer.Serialize(JsonSerializer.Deserialize(nullField, rpc.MixedContainer), rpc.MixedContainer) == nullField,
          "heterogeneous field preserves explicit null")
    let tagged = "{\"value\":\"sample\",\"kind\":\"sample\"}"
    for wire in []string{"\"plain\"", tagged} {
        let root = JsonSerializer.Deserialize(wire, rpc.MixedTagged)
        Check(JsonSerializer.Serialize(root, rpc.MixedTagged) == wire, "mixed root must not require a tag on strings")
        let nested = "{\"tagged\":$wire}"
        Check(JsonSerializer.Serialize(JsonSerializer.Deserialize(nested, rpc.MixedContainer), rpc.MixedContainer) == nested,
              "mixed field preserves objects and strings")
    }
    let objectOnly = JsonSerializer.Deserialize(tagged, rpc.ObjectTagged)
    Check(objectOnly is ObjectTaggedSample && JsonSerializer.Serialize(objectOnly, rpc.ObjectTagged) == tagged,
          "explicitly object-only composition keeps typed variants")
}

func CheckConditionalTags() {
    let rpc = RpcJsonContext.Default
    Check(JsonSerializer.Serialize(JsonSerializer.Deserialize("{}", rpc.ConditionalTag), rpc.ConditionalTag) == "{}",
          "conditional kind is not a mandatory root discriminator")
    let wire = "{\"kind\":\"labelled\",\"note\":\"sample\"}"
    let data = JsonSerializer.Deserialize(wire, rpc.ConditionalTag)
    Check(JsonSerializer.Serialize(data, rpc.ConditionalTag) == wire,
          "the conditional object retains its data without a projected arm")
    let orphanWire = "{\"kind\":\"first\",\"value\":\"text\",\"other\":\"also text\"}"
    let orphan = JsonSerializer.Deserialize(orphanWire, rpc.OrphanConditionalChoice)
    Check(orphan is OrphanConditionalChoiceFirst && JsonSerializer.Serialize(orphan, rpc.OrphanConditionalChoice) == orphanWire,
          "orphan then and else do not project fields into a typed arm")
    for conditional in []string{"{\"kind\":\"first\",\"value\":\"text\"}",
        "{\"kind\":\"first\",\"marker\":true,\"value\":17,\"receipt\":9007199254740993}",
        "{\"kind\":\"mapped\",\"marker\":true,\"safe\":\"kept\"}"} {
        let variant = JsonSerializer.Deserialize(conditional, rpc.ActiveConditionalChoice)
        using let expected = JsonDocument.Parse(conditional)
        let restored = JsonSerializer.SerializeToElement(variant, rpc.ActiveConditionalChoice)
        Check(!(variant is UnknownActiveConditionalChoice) && JsonElement.DeepEquals(restored, expected.RootElement),
            "raw tagged payload retains conditionally required and pattern-admitted members")
        if expected.RootElement.TryGetProperty("receipt", out let receipt) {
            Check(restored.GetProperty("receipt").GetRawText() == receipt.GetRawText(), "raw arm preserves receipt lexeme")
        }
    }
    for nested in []string{"{\"variant\":{}}", "{\"variant\":$wire}"} {
        let value = JsonSerializer.Deserialize(nested, rpc.ConditionalContainer)
        Check(value.Variant != nil && JsonSerializer.Serialize(value, rpc.ConditionalContainer) == nested,
              "dependency-only kind is not a mandatory nested discriminator")
    }
}

func CheckNullableMoney() {
    let rpc = RpcJsonContext.Default
    let price decimal = JsonSerializer.Deserialize("0.1", rpc.NullablePrice).Value
    Check(price == 0.1m && JsonSerializer.Deserialize("null", rpc.NullablePrice) == nil,
          "nullable price root uses decimal")
    for wire in []string{"{}", "{\"price\":null,\"fee\":null}", "{\"price\":0.1,\"fee\":0.1}"} {
        let quote = JsonSerializer.Deserialize(wire, rpc.PriceQuote)
        let fee OptionalMoney = quote.Fee
        let expected decimal? = if wire.Contains("0.1") { 0.1m } else { nil }
        Check(quote.Price.Present == (wire != "{}") && quote.Price.Value == expected &&
              fee.Present == quote.Price.Present && fee.Value == expected &&
              JsonSerializer.Serialize(quote, rpc.PriceQuote) == wire, "nullable projected money round trip")
    }
}

func CheckNullRequestId() {
    let info = RpcJsonContext.Default.RequestId
    let missing RequestId? = nil
    Check(JsonSerializer.Serialize(missing, typeof(RequestId), RpcJsonContext.Default) == "null", "null request ID")
    Check(JsonSerializer.Serialize(RequestId(default(JsonElement)), info) == "null", "undefined request ID")
    for wire in []string{"null", "1.25e+1", "\"request-1\""} {
        let id = JsonSerializer.Deserialize(wire, info)
        Check(JsonSerializer.Serialize(id, info) == wire, "request ID token round trip")
    }
    let parsed = JsonSerializer.Deserialize("null", info)
    Check(JsonSerializer.Serialize(parsed, info) == "null", "parse-error ID round-trip")
}

func CheckObjectComposition() {
    let info = RpcJsonContext.Default.CompositionExample
    for token in []string{"17", "\"seventeen\""} {
        let raw = "{\"value\":$token}"
        let wire = "{\"extended\":{\"sessionId\":\"sample\",\"extra\":\"keep\"},\"exclusive\":$raw,\"inclusive\":$raw}"
        let value = JsonSerializer.Deserialize(wire, info)
        Check(value.Extended!!.SessionId == "sample" && value.Extended!!.Extra == "keep", "field reference siblings")
        Check(value.Exclusive.GetProperty("value").GetRawText() == token &&
              value.Inclusive!!.Value.GetRawText() == token, "overlapping alternatives")
        Check(JsonSerializer.Serialize(value, info) == wire, "composed fields round trip")
    }
}

func CheckOverlappingDeclarations() {
    let rpc = RpcJsonContext.Default
    let composed = "{\"payload\":{\"left\":4,\"right\":\"sample\"},\"shared\":{\"label\":\"kept\"}}"
    for fields in []string{"{\"a\":1,\"b\":2}", "{\"a\":\"one\",\"b\":\"two\"}"} {
        let root = JsonSerializer.Deserialize(fields, rpc.ConflictingMap)
        Check(JsonSerializer.Serialize(root, rpc.ConflictingMap) == fields, "scoped map conflicts preserve either alternative")
        let wire = "{\"object\":$composed,\"map\":$fields,\"typed\":{\"one\":1}}"
        let data = JsonSerializer.Deserialize(wire, rpc.OverlapContainer)
        Check(data.Object!!.Payload.GetProperty("left").GetInt32() == 4 &&
              data.Object!!.Shared!!.Label == "kept" && data.Typed!!["one"] == 1,
              "only the conflicting field falls back, equivalent declarations stay typed")
        Check(data.Map.GetRawText() == fields && JsonSerializer.Serialize(data, rpc.OverlapContainer) == wire,
              "composed field and map preserve all values")
    }
    let openMap = "{\"count\":1,\"label\":\"sample\"}"
    let raw = JsonSerializer.Deserialize(openMap, rpc.OpenMap)
    Check(raw.Value.GetProperty("label").GetString() == "sample" && JsonSerializer.Serialize(raw, rpc.OpenMap) == openMap,
          "unconstrained object alternative preserves noninteger values at the root")
    let nested = "{\"open\":$openMap,\"typedAlternatives\":{\"count\":2}}"
    let value = JsonSerializer.Deserialize(nested, rpc.OverlapContainer)
    let count int64 = value.TypedAlternatives!!["count"]
    Check(count == 2 && value.Open.GetProperty("count").GetInt32() == 1 &&
          JsonSerializer.Serialize(value, rpc.OverlapContainer) == nested,
          "open map falls back in a member while equivalent typed alternatives stay typed")
    let explicitOpen = JsonSerializer.Deserialize(openMap, rpc.OpenMapTrue)
    Check(explicitOpen.Value.GetProperty("label").GetString() == "sample" &&
          JsonSerializer.Serialize(explicitOpen, rpc.OpenMapTrue) == openMap,
          "explicitly open alternative also preserves noninteger values")
    let typedMap = "{\"count\":3}"
    let omitted = JsonSerializer.Deserialize(typedMap, rpc.EnclosedMapOmitted)
    let explicitTrue = JsonSerializer.Deserialize(typedMap, rpc.EnclosedMapTrue)
    let first int64 = omitted.Value["count"]
    let second int64 = explicitTrue.Value["count"]
    Check(first == 3 && second == 3 &&
          JsonSerializer.Serialize(omitted, rpc.EnclosedMapOmitted) == typedMap &&
          JsonSerializer.Serialize(explicitTrue, rpc.EnclosedMapTrue) == typedMap,
          "enclosing typed map restricts both explicit and implicit open alternatives")
}

func CheckNamedAndMapAlternatives() {
    let rpc = RpcJsonContext.Default
    let integerWire = "{\"value\":7}"
    let integer = JsonSerializer.Deserialize(integerWire, rpc.NamedOrMap)
    Check(integer.Value.GetInt32() == 7 && JsonSerializer.Serialize(integer, rpc.NamedOrMap) == integerWire,
          "explicit integer stays lossless beside a map alternative")
    let mapWire = "{\"value\":\"sample\",\"other\":\"kept\"}"
    let fromMap = JsonSerializer.Deserialize(mapWire, rpc.NamedOrMap)
    Check(fromMap.Value.GetString() == "sample" && fromMap.AdditionalProperties["other"].GetString() == "kept" &&
          JsonSerializer.Serialize(fromMap, rpc.NamedOrMap) == mapWire, "map values remain valid at named and unnamed keys")
    let equivalentWire = "{\"value\":7,\"other\":8}"
    let equivalent = JsonSerializer.Deserialize(equivalentWire, rpc.NamedOrEquivalentMap)
    let typed int64? = equivalent.Value
    Check(typed == 7 && equivalent.AdditionalProperties["other"].GetInt32() == 8 &&
          JsonSerializer.Serialize(equivalent, rpc.NamedOrEquivalentMap) == equivalentWire,
          "equivalent named and map declarations keep the known member typed")

    for nestedWire in []string{integerWire, mapWire, "{\"value\":true}"} {
        let nested = JsonSerializer.Deserialize(nestedWire, rpc.NamedOrNestedMap)
        Check(JsonSerializer.Serialize(nested, rpc.NamedOrNestedMap) == nestedWire,
              "nested map alternatives preserve integers, strings, and booleans")
    }
    let restricted = JsonSerializer.Deserialize(integerWire, rpc.EnclosedNamedMap)
    let enclosedValue int64? = restricted.Value
    Check(enclosedValue == 7 && JsonSerializer.Serialize(restricted, rpc.EnclosedNamedMap) == integerWire,
          "an enclosing map that applies to the named key keeps its exact representation typed")
    let patternWire = "{\"value\":\"sample\"}"
    let pattern = JsonSerializer.Deserialize(patternWire, rpc.PatternExemptNamedMap)
    Check(pattern.Value.GetString() == "sample" && JsonSerializer.Serialize(pattern, rpc.PatternExemptNamedMap) == patternWire,
          "pattern properties can exempt a key from the enclosing map restriction")

    let nestedNamed = JsonSerializer.Deserialize(integerWire, rpc.NestedNamedOrMap)
    Check(nestedNamed.Value.GetInt32() == 7 && JsonSerializer.Serialize(nestedNamed, rpc.NestedNamedOrMap) == integerWire,
          "a nested named arm retains its integer beside an outer string map")
    let nestedAsMap = JsonSerializer.Deserialize(mapWire, rpc.NestedNamedOrMap)
    Check(nestedAsMap.Value.GetString() == "sample" && JsonSerializer.Serialize(nestedAsMap, rpc.NestedNamedOrMap) == mapWire,
          "the outer string map can supply a value that the nested named arm declares")
    let conjoined = JsonSerializer.Deserialize(equivalentWire, rpc.NamedOrConjoinedIntegerMap)
    let conjoinedValue int64? = conjoined.Value
    Check(conjoinedValue == 7 && conjoined.AdditionalProperties["other"].GetInt32() == 8 &&
          JsonSerializer.Serialize(conjoined, rpc.NamedOrConjoinedIntegerMap) == equivalentWire,
          "permissive allOf fragments do not widen an applicable integer map")
    let implicitOpen = JsonSerializer.Deserialize(mapWire, rpc.NamedOrImplicitOpen)
    Check(implicitOpen.Value.GetString() == "sample" && JsonSerializer.Serialize(implicitOpen, rpc.NamedOrImplicitOpen) == mapWire,
          "omitting additionalProperties on a whole arm accepts the mapped string")
    let explicitOpen = JsonSerializer.Deserialize(mapWire, rpc.NamedOrExplicitOpen)
    Check(explicitOpen.Value.GetString() == "sample" && JsonSerializer.Serialize(explicitOpen, rpc.NamedOrExplicitOpen) == mapWire,
          "explicit and implicit open arms preserve the same named string")
    let closed = JsonSerializer.Deserialize(integerWire, rpc.NamedOrClosedChoice)
    let closedValue int64? = closed.Value
    Check(closedValue == 7 && JsonSerializer.Serialize(closed, rpc.NamedOrClosedChoice) == integerWire,
          "omitted rules and non-object branches do not open a closed object arm")
}

func CheckClosedPatternAlternatives() {
    let rpc = RpcJsonContext.Default
    let integerWire = "{\"value\":7}"
    let unrelated = JsonSerializer.Deserialize(integerWire, rpc.ClosedUnrelatedPatterns)
    let unrelatedValue int64? = unrelated.Value
    Check(unrelatedValue == 7 && JsonSerializer.Serialize(unrelated, rpc.ClosedUnrelatedPatterns) == integerWire,
          "nonmatching anchored literals leave the closed arm closed for this key")
    let empty = JsonSerializer.Deserialize(integerWire, rpc.ClosedEmptyPatterns)
    let emptyValue int64? = empty.Value
    Check(emptyValue == 7 && JsonSerializer.Serialize(empty, rpc.ClosedEmptyPatterns) == integerWire,
          "an empty pattern map exempts no keys")

    let textWire = "{\"value\":\"sample\"}"
    let matched = JsonSerializer.Deserialize(textWire, rpc.ClosedMatchingPattern)
    Check(matched.Value.GetString() == "sample" && JsonSerializer.Serialize(matched, rpc.ClosedMatchingPattern) == textWire,
          "a matching literal pattern exempts the named key from closure")
    let uncertain = JsonSerializer.Deserialize(textWire, rpc.ClosedUncertainPattern)
    Check(uncertain.Value.GetString() == "sample" && JsonSerializer.Serialize(uncertain, rpc.ClosedUncertainPattern) == textWire,
          "unresolved pattern semantics keep the value raw")
}

func CheckPatternAdmittedData() {
    let rpc = RpcJsonContext.Default
    let labelWire = "{\"label\":\"sample\"}"
    let closed = JsonSerializer.Deserialize(labelWire, rpc.ClosedUnrelatedPatterns)
    Check(JsonSerializer.Serialize(closed, rpc.ClosedUnrelatedPatterns) == labelWire,
          "closed alternatives retain separately admitted pattern keys")

    let mapWire = "{\"label\":\"sample\",\"count\":7}"
    let counts = JsonSerializer.Deserialize(mapWire, rpc.PatternedCounts)
    Check(JsonSerializer.Serialize(counts, rpc.PatternedCounts) == mapWire,
          "a map retains pattern values alongside differently typed ordinary keys")

    let nestedWire = "{\"details\":{\"count\":7,\"label\":\"sample\"}}"
    let nested = JsonSerializer.Deserialize(nestedWire, rpc.PatternDetailsContainer)
    let count int64? = nested.Details!!.Count
    Check(count == 7 && JsonSerializer.Serialize(nested, rpc.PatternDetailsContainer) == nestedWire,
          "a pattern beside a reference retains unmodeled keys without widening named fields")

    let taggedWire = "{\"kind\":\"counted\",\"count\":7,\"label\":\"sample\"}"
    let tagged = JsonSerializer.Deserialize(taggedWire, rpc.PatternedDecision)
    Check(tagged is PatternedDecisionCounted arm && arm.Data.Count == 7 &&
          JsonSerializer.Serialize(tagged, rpc.PatternedDecision) == taggedWire,
          "shared patterns retain their keys in a typed tagged arm")
}

func CheckComposedKindUnion() {
    let rpc = RpcJsonContext.Default
    let future = "{\"kind\":\"future\",\"payload\":{\"count\":42}}"
    let result = JsonSerializer.Deserialize(future, rpc.StatusReadDecisionResult)
    Check(result.Value.GetProperty("kind").GetString() == "future" &&
          result.Value.GetProperty("payload").GetProperty("count").GetInt32() == 42 &&
          JsonSerializer.Serialize(result, rpc.StatusReadDecisionResult) == future, "allOf result keeps a future union arm")
    let nestedWire = "{\"decision\":$future}"
    let nested = JsonSerializer.Deserialize(nestedWire, rpc.WrappedDecisionContainer)
    Check(nested.Decision!!.Value.GetProperty("payload").GetProperty("count").GetInt32() == 42 &&
          JsonSerializer.Serialize(nested, rpc.WrappedDecisionContainer) == nestedWire, "allOf field keeps a future union arm")
}

func CheckDecimalAliases() {
    let rpc = RpcJsonContext.Default
    let unsigned = "18446744073709551615"
    let wire = "{\"total\":9007199254740993.01,\"count\":$unsigned}"
    let amount = JsonSerializer.Deserialize(wire, rpc.AliasedPrice)
    let total decimal = amount.Total
    Check(total == 9007199254740993.01m && JsonSerializer.Serialize(amount, rpc.AliasedPrice) == wire,
          "intermediate annotation keeps member precision")
    let root = JsonSerializer.Deserialize("9007199254740993.01", rpc.QuotedAmount)
    Check(root.Value == total && JsonSerializer.Serialize(root, rpc.QuotedAmount) == "9007199254740993.01",
          "intermediate annotation keeps root precision")
    let count uint64 = amount.Count
    let unsignedRoot = JsonSerializer.Deserialize(unsigned, rpc.UnsignedCount)
    Check(count == uint64.MaxValue && unsignedRoot.Value == count &&
          JsonSerializer.Serialize(unsignedRoot, rpc.UnsignedCount) == unsigned,
          "outer uint64 overrides inherited decimal at root and member")
}

func CheckRecursiveShapes() {
    let rpc = RpcJsonContext.Default
    let local = "{\"root\":{\"label\":\"a\",\"next\":{\"label\":\"b\"}},\"other\":{\"label\":\"c\"}}"
    let tree = JsonSerializer.Deserialize(local, rpc.LocalTree)
    let reused LocalTreeRoot? = tree.Other
    Check(tree.Root!!.Next!!.Label == "b" && reused!!.Label == "c", "recursive local name reuse")
    Check(JsonSerializer.Serialize(tree, rpc.LocalTree) == local, "recursive local round trip")
    let dynamic = "{\"label\":\"outer\",\"child\":{\"next\":{\"label\":\"inner\"}}}"
    let nested = JsonSerializer.Deserialize(dynamic, rpc.DynamicTree)
    Check(nested.Child!!.Next!!.Label == "inner", "dynamic recursion uses outer resource")
    Check(JsonSerializer.Serialize(nested, rpc.DynamicTree) == dynamic, "dynamic recursive round trip")
}

func CheckUnions() {
    let context = SessionEventsJsonContext.Default
    let prefix = "{\"id\":\"1\",\"timestamp\":\"now\",\"parentId\":null,"
    let pairWire = prefix + "\"type\":\"session.pair\",\"data\":{\"left\":4,\"right\":\"sample\"}}"
    let pair = cast[SessionPairEvent](JsonSerializer.Deserialize(pairWire, context.SessionEvent))
    let authored = JsonSerializer.Deserialize("{\"left\":5}", context.SessionPairData)
    Check(pair.Type == "session.pair" && pair.Envelope.Type == pair.Type &&
          pair.Data.GetProperty("left").GetInt32() == 4 &&
          pair.Data.GetProperty("right").GetString() == "sample" && authored.Left == 5 &&
          JsonSerializer.Serialize(pair, context.SessionEvent) == pairWire,
          "scoped alias tag retains both data declarations without replacing the authored DTO")
    let futurePairWire = prefix + "\"type\":\"session.pair.v2\",\"data\":{\"left\":4,\"right\":\"sample\"}}"
    let futurePair = JsonSerializer.Deserialize(futurePairWire, context.SessionEvent)
    Check(futurePair is UnknownSessionEvent && JsonSerializer.Serialize(futurePair, context.SessionEvent) == futurePairWire,
          "unrecognized alias tag stays unknown")
    let summaryWire = prefix + "\"type\":\"session.summary\",\"data\":{\"ambient\":\"common\",\"detail\":7}}"
    let summary = cast[SessionSummaryEvent](JsonSerializer.Deserialize(summaryWire, context.SessionEvent))
    Check(summary.Type == "session.summary" && summary.Envelope.Type == summary.Type &&
          summary.Data.GetProperty("ambient").GetString() == "common" && summary.Data.GetProperty("detail").GetInt32() == 7 &&
          JsonSerializer.Serialize(summary, context.SessionEvent) == summaryWire,
          "known variant preserves common envelope data alongside its case fields")
    let raw = "{\"\\ud800\":[18446744073709551615, \"\\udc00\",null]}"
    let unknown = JsonSerializer.Deserialize(prefix + "\"data\":$raw,\"type\":\"FuTure.V2\"}", context.SessionEvent)
    Check(unknown is UnknownSessionEvent && unknown.Type == "FuTure.V2" && unknown.Envelope.Type == unknown.Type, "unknown event discriminator")
    Check(cast[UnknownSessionEvent](unknown).RawData.GetRawText() == raw, "opaque event data")
    let roundTrip = JsonSerializer.Serialize(unknown, context.SessionEvent)
    Check(roundTrip == prefix + "\"type\":\"FuTure.V2\",\"data\":$raw}", "opaque event wire")
    Console.WriteLine(roundTrip)
    for tag in []string{"session.start", "new.event"} {
        let eventJson = prefix + "\"type\":\"$tag\",\"data\":{},\"checkpoint\":true}"
        let checkpoint = JsonSerializer.Deserialize(eventJson, context.SessionEvent)
        Check(checkpoint.Envelope.Checkpoint == true && JsonSerializer.Serialize(checkpoint, context.SessionEvent) == eventJson, "additive envelope field")
    }
    let known = JsonSerializer.Deserialize(prefix + "\"data\":{\"ignored\":2,\"text\":\"ok\"," +
        "\"details\":{\"ignored\":3,\"n\":7},\"raw\":$raw},\"type\":\"user.message\",\"ephemeral\":false}", context.SessionEvent)
    Check(known is UserMessageEvent && known.Envelope.Type == "user.message" && cast[UserMessageEvent](known).Data.Text == "ok", "event payload")
    Check(JsonSerializer.Serialize(known, context.SessionEvent) == prefix + "\"type\":\"user.message\",\"data\":" +
          "{\"text\":\"ok\",\"details\":{\"n\":7},\"raw\":$raw},\"ephemeral\":false}", "known event unknown fields")

    let patternedWire = prefix + "\"type\":\"user.message\",\"data\":{\"text\":\"ok\"}," +
        "\"additionalProperties\":7,\"additionalProperties1\":\"note\",\"label\":\"sample\"}"
    let patterned = JsonSerializer.Deserialize(patternedWire, context.SessionEvent)
    let authoredCount int64? = patterned.Envelope.AdditionalProperties
    Check(authoredCount == 7 && patterned.Envelope.AdditionalProperties1 == "note" &&
          JsonSerializer.Serialize(patterned, context.SessionEvent) == patternedWire,
          "closed envelope copy preserves authored names and the patterned key across two bag-name collisions")

    let nullNote = prefix + "\"type\":\"session.note\",\"data\":null}"
    let note = cast[SessionNoteEvent](JsonSerializer.Deserialize(nullNote, context.SessionEvent))
    Check(note.Data == nil && JsonSerializer.Serialize(note, context.SessionEvent) == nullNote, "known nullable event data")
    let typedNote = prefix + "\"type\":\"session.note\",\"data\":{\"reason\":\"sample\"}}"
    let withData = cast[SessionNoteEvent](JsonSerializer.Deserialize(typedNote, context.SessionEvent))
    Check(withData.Data!!.Reason == "sample" && JsonSerializer.Serialize(withData, context.SessionEvent) == typedNote, "known non-null event data")

    let rpc = RpcJsonContext.Default
    let decision = "{\"payload\":$raw,\"kind\":\"vNext\"}"
    let other = JsonSerializer.Deserialize(decision, rpc.Decision)
    Check(other is UnknownDecision && other.Kind == "vNext", "unknown kind")
    Check(cast[UnknownDecision](other).RawData.GetRawText() == decision, "raw decision")
    Check(JsonSerializer.Serialize(other, rpc.Decision) == decision, "unknown kind wire")
    let knownDecision = JsonSerializer.Deserialize("{\"reason\":\"no\",\"ignored\":true,\"kind\":\"deny\"}", rpc.Decision)
    Check(knownDecision is DecisionDeny && cast[DecisionDeny](knownDecision).Data.Reason == "no", "kind payload")
    Check(JsonSerializer.Serialize(knownDecision, rpc.Decision) == "{\"kind\":\"deny\",\"reason\":\"no\"}", "known kind wire")
    let constructed Decision = DecisionDeny(DecisionDenyPayload{Reason: "no"})
    Check(JsonSerializer.Serialize(constructed, rpc.Decision) == "{\"kind\":\"deny\",\"reason\":\"no\"}", "enum discriminator default")
    let payload = DecisionDenyPayload{Kind: "allow", Reason: "no"}
    let conflicting Decision = DecisionDeny(payload)
    for tag in []string{"allow", "later"} {
        payload.Kind = tag
        let serialized = JsonSerializer.Serialize(conflicting, rpc.Decision)
        let restored = JsonSerializer.Deserialize(serialized, rpc.Decision)
        Check(restored is DecisionDeny && cast[DecisionDeny](restored).Data.Reason == "no", "variant controls written tag")
        Check(payload.Kind == tag, "serializing discriminator must not mutate payload")
    }
}

func CheckEventObjectClosure() {
    let info = SessionEventsJsonContext.Default.SessionEvent
    let prefix = "{\"id\":\"1\",\"timestamp\":\"now\",\"parentId\":null,"
    let closedData = "{\"count\":8,\"ambient\":\"common\"}"
    let closedWire = prefix + "\"type\":\"session.closed\",\"data\":$closedData}"
    let closed = cast[SessionClosedEvent](JsonSerializer.Deserialize(closedWire, info))
    let authored ClosedEventPayload = closed.Data
    Check(authored.Count == 8 && authored.Ambient == "common" &&
          JsonSerializer.Serialize(closed, info) == closedWire, "closed case keeps its authored DTO")
    let nullableWire = prefix + "\"type\":\"session.closedNullable\",\"data\":$closedData}"
    let nullable = cast[SessionClosedNullableEvent](JsonSerializer.Deserialize(nullableWire, info))
    Check(nullable.Data!!.Count == 8 && JsonSerializer.Serialize(nullable, info) == nullableWire,
          "closed object remains typed alongside null")
    let enclosingWire = prefix + "\"type\":\"session.enclosingClosed\",\"data\":$closedData}"
    let enclosing = cast[SessionEnclosingClosedEvent](JsonSerializer.Deserialize(enclosingWire, info))
    Check(enclosing.Data!!.Count == 8 && JsonSerializer.Serialize(enclosing, info) == enclosingWire,
          "enclosing closure restricts a referenced open object arm")
    let extraData = "{\"count\":8,\"extra\":\"kept\"}"
    for tag in []string{"session.open", "session.openNullable", "session.equivalentOpen"} {
        let wire = prefix + "\"type\":\"$tag\",\"data\":$extraData}"
        let value = JsonSerializer.Deserialize(wire, info)
        let raw = switch value {
            case item is SessionOpenEvent: item.Data
            case item is SessionOpenNullableEvent: item.Data
            case item is SessionEquivalentOpenEvent: item.Data
            default: throw InvalidOperationException("Expected a known open event.")
        }
        Check(value.Type == tag && raw.GetProperty("extra").GetString() == "kept" &&
              JsonSerializer.Serialize(value, info) == wire, "open object retains valid extra keys")
    }
    let nullOpen = prefix + "\"type\":\"session.openNullable\",\"data\":null}"
    let openValue = cast[SessionOpenNullableEvent](JsonSerializer.Deserialize(nullOpen, info))
    let nullClosed = prefix + "\"type\":\"session.closedNullable\",\"data\":null}"
    let closedValue = cast[SessionClosedNullableEvent](JsonSerializer.Deserialize(nullClosed, info))
    Check(openValue.Data.ValueKind == JsonValueKind.Null && closedValue.Data == nil &&
          JsonSerializer.Serialize(openValue, info) == nullOpen && JsonSerializer.Serialize(closedValue, info) == nullClosed,
          "raw and typed nullable event payloads retain wire null")
}

func CheckTaggedEventPayloads() {
    let info = SessionEventsJsonContext.Default.SessionEvent
    let prefix = "{\"id\":\"1\",\"timestamp\":\"now\",\"parentId\":null,"
    for data in []string{"{\"kind\":\"fixed\",\"count\":8}", "{\"kind\":\"loose\",\"count\":8,\"extra\":\"kept\"}"} {
        let wire = prefix + "\"type\":\"session.tagged\",\"data\":$data}"
        let value = cast[SessionTaggedEvent](JsonSerializer.Deserialize(wire, info))
        Check(value.Type == "session.tagged" && value.Envelope.Type == value.Type &&
              value.Data.GetRawText() == data && JsonSerializer.Serialize(value, info) == wire,
              "known outer tag preserves raw data when an open tagged arm drops extras")
    }
    let retainedWire = prefix + "\"type\":\"session.taggedRetained\",\"data\":{\"kind\":\"loose\",\"count\":8,\"extra\":\"kept\"}}"
    let retained = cast[SessionTaggedRetainedEvent](JsonSerializer.Deserialize(retainedWire, info))
    let body TaggedRetainedBody = retained.Data
    let loose = cast[TaggedRetainedBodyLoose](body)
    Check(retained.Type == "session.taggedRetained" && loose.Data.Count == 8 &&
          loose.Data.AdditionalProperties["extra"].GetString() == "kept" &&
          JsonSerializer.Serialize(retained, info) == retainedWire,
          "known event remains typed when each tagged arm closes extras or retains them")
}

func CheckReferenceSiteUnions() {
    let rpc = RpcJsonContext.Default
    let alias = "{\"label\":\"outer\",\"kind\":\"sample\",\"child\":{\"label\":\"plain\"}}"
    let aliased = JsonSerializer.Deserialize(alias, rpc.AliasedDecision)
    let child PlainDecisionBase = cast[AliasedDecisionSample](aliased).Data.Child!!
    Check(child.Label == "plain" && JsonSerializer.Serialize(aliased, rpc.AliasedDecision) == alias,
          "union alias must not capture a plain base reference")
    let known = "{\"shared\":\"base\",\"note\":\"site\",\"kind\":\"sample\",\"score\":5,\"opaque\":{\"value\":1.25e+1}}"
    let root = JsonSerializer.Deserialize(known, rpc.ReferenceSiteDecision)
    let sample = cast[ReferenceSiteDecisionSample](root)
    Check(sample.Data.Shared == "base" && sample.Data.Note == "site" && sample.Data.Score == 5, "root union reference scopes")
    Check(JsonSerializer.Serialize(root, rpc.ReferenceSiteDecision) == known, "root union known round trip")
    let future = "{\"kind\":\"future\", \"details\":[1.25e+1]}"
    let unknown = JsonSerializer.Deserialize(future, rpc.ReferenceSiteDecision)
    Check(unknown is UnknownReferenceSiteDecision && JsonSerializer.Serialize(unknown, rpc.ReferenceSiteDecision) == future,
          "root union unknown round trip")

    let nested = "{\"decision\":{\"shared\":\"base\",\"note\":\"field\",\"kind\":\"nested\",\"score\":9}}"
    let container = JsonSerializer.Deserialize(nested, rpc.ReferenceSiteContainer)
    let choice = cast[ReferenceSiteContainerDecisionNested](container.Decision!!)
    Check(choice.Data.Shared == "base" && choice.Data.Note == "field" && choice.Data.Score == 9, "field union reference scopes")
    Check(JsonSerializer.Serialize(container, rpc.ReferenceSiteContainer) == nested, "field union known round trip")
    let nestedFuture = "{\"decision\":$future}"
    let unknownField = JsonSerializer.Deserialize(nestedFuture, rpc.ReferenceSiteContainer)
    Check(unknownField.Decision is UnknownReferenceSiteContainerDecision &&
          JsonSerializer.Serialize(unknownField, rpc.ReferenceSiteContainer) == nestedFuture, "field union unknown round trip")
}

func CheckTables() {
    let route = ContractRouterTable.Lookup("session.send")!!
    Check(route.Scope == "session" && route.ImplementationPath == "send" && route.ParamsArity == 1, "session route")
    Check(route.Access.OwnerOnly && route.Access.NoExtension && route.Access.LocalAuthority, "admission flags")
    Check(ContractRouterTable.Lookup("providerToken.acquire")!!.Scope == "clientSession", "session callback route")
    Check(ContractRouterTable.Lookup("host.event")!!.Scope == "clientGlobal", "global callback route")
    Check(ContractRouterTable.Lookup("preview")!!.ParamsArity == 0, "no params")
    Check(ContractRouterTable.Lookup("status.get") == nil, "engine route leaked")
    Check(ContractMetadataTable.Lookup("status.get")!!.Handling == "engine", "engine metadata")
    let metadata = ContractMetadataTable.Lookup("hidden")!!
    Check(metadata.Stability == "experimental" && metadata.Feature == "server" && metadata.Visibility == "internal", "metadata")
    Check(ContractMetadataTable.Lookup("session.send")!!.Access.OwnerOnly, "metadata access")
    Check(ContractExperimentalFieldsTable.Lookup("session.create")!!.SequenceEqual([]string{"badge", "callbacks", "callbacks.onPlan", "choice", "layout", "preview"}), "create fields")
    let create = RpcJsonContext.Default.SessionCreateParams
    Check(JsonSerializer.Serialize(JsonSerializer.Deserialize("{}", create), create) == "{}", "inactive branch leaves the empty object intact")
    for (wire, choice) in [](string, JsonValueKind){
        ("{\"model\":\"sample\",\"preview\":true,\"choice\":4,\"layout\":\"plain\",\"badge\":false}", JsonValueKind.Number),
        ("{\"choice\":\"default\"}", JsonValueKind.String)
    } {
        let value = JsonSerializer.Deserialize(wire, create)
        Check(value.Value.GetProperty("choice").ValueKind == choice, "raw params retain either conditional value")
        let roundTrip = JsonSerializer.SerializeToElement(value, create)
        let actualChoice = roundTrip.GetProperty("choice")
        if choice == JsonValueKind.Number {
            Check(roundTrip.EnumerateObject().Count() == 5 && actualChoice.GetInt32() == 4 &&
                  roundTrip.GetProperty("model").GetString() == "sample" && roundTrip.GetProperty("preview").GetBoolean() &&
                  roundTrip.GetProperty("layout").GetString() == "plain" && !roundTrip.GetProperty("badge").GetBoolean(),
                  "then branch and dependent declarations round trip")
        } else {
            Check(roundTrip.EnumerateObject().Count() == 1 && actualChoice.GetString() == "default",
                  "else branch round trip omits absent declarations")
        }
    }
    Check(ContractExperimentalFieldsTable.Lookup("session.resume")!!.SequenceEqual([]string{"callbacks", "callbacks.onTask", "highlight"}), "resume callbacks")
    Check(ContractExperimentalFieldsTable.Lookup("connect")!!.Single() == "purpose" &&
          ContractExperimentalFieldsTable.LookupIncoming("connect")!!.Single() == "purpose" &&
          ContractExperimentalFieldsTable.LookupOutgoing("connect") == nil, "inbound field table is unambiguous")
    Check(ContractMetadataTable.Lookup("connect") == nil &&
          ContractMetadataTable.LookupIncoming("connect")!!.Feature == "core" &&
          ContractMetadataTable.LookupOutgoing("connect")!!.Feature == "connect", "metadata retains both directions")
    Check(ContractExperimentalFieldsTable.Lookup("session.send")!!.Single() == "extra", "send field")
    Check(typeof(ServerRpcProxy).GetMethod("HiddenAsync") == nil && typeof(SessionRpcProxy).GetMethod("HiddenAsync") == nil, "internal method leaked")
    Check(!typeof(InternalServerRpcProxy).IsPublic && !typeof(InternalSessionRpcProxy).IsPublic, "internal proxy leaked")
    Check(!typeof(IInternalProviderTokenHandler).IsPublic && typeof(IProviderTokenHandler).GetMethod("InspectAsync") == nil, "internal callback leaked")
    Check(typeof(ClientRpcHandlers).GetMethod("RegisterInternalProviderToken") == nil, "internal registration leaked")
    for method in []MethodInfo{
        typeof(ServerRpcProxy).GetMethod("PreviewAsync")!!,
        typeof(SessionRpcProxy).GetMethod("HistoryReadAsync")!!,
        typeof(InternalServerRpcProxy).GetMethod("HiddenAsync", BindingFlags.NonPublic | BindingFlags.Instance)!!,
        typeof(InternalSessionRpcProxy).GetMethod("HiddenAsync", BindingFlags.NonPublic | BindingFlags.Instance)!!,
        typeof(IProviderTokenHandler).GetMethod("AcquireAsync")!!,
        typeof(ClientRpcHandlers).GetMethod("RegisterProviderToken")!!
    } {
        Check(method.GetCustomAttribute[ExperimentalAttribute]().DiagnosticId == "GALAXY0001", "experimental metadata")
    }
    Check(!typeof(SessionRpcProxy).GetMethod("SendAsync")!!.IsDefined(typeof(ExperimentalAttribute), false), "stable method")
}

func CheckCancellationDirections() {
    let method = "$/cancelRequest"
    let incoming = ContractMetadataTable.LookupIncoming(method)
    let outgoing = ContractMetadataTable.LookupOutgoing(method)
    Check(incoming?.Handling == "engine" && incoming?.Feature == "core" &&
          outgoing?.Handling == "engine" && outgoing?.Feature == "core", "separate engine cancellation metadata")
    Check(ContractMetadataTable.Lookup(method) == nil &&
          ContractRouterTable.LookupIncoming(method) == nil && ContractRouterTable.LookupOutgoing(method) == nil,
          "shared name is ambiguous and not routed")
    let transport = RecordingTransport()
    let context = RpcJsonContext.Default
    let parameters = JsonSerializer.Deserialize("{\"id\":\"caller\"}", context.CancelRequestParams)
    ServerRpcProxy(transport).CancelRequestAsync(parameters, CancellationToken.None).GetAwaiter().GetResult()
    Check(transport.Notification == method && transport.CancelId == "caller", "typed inbound cancellation")
    let handler = CancellationRecorder()
    ClientRpcHandlers.RegisterCancelRequest(transport, handler)
    Check(transport.Registered == method && transport.Session == nil, "global cancellation callback registration")
    let reply = transport.Callback!!.Invoke(JsonElement.Parse("{\"id\":9007199254740993}"), CancellationToken.None).GetAwaiter().GetResult()
    Check(reply.ValueKind == JsonValueKind.Undefined && handler.Id.GetInt64() == 9007199254740993,
          "typed outbound cancellation preserves the inherited numeric ID without a result")
}

func CheckDirectionalTypeNames() {
    let rpc = RpcJsonContext.Default
    let incoming = JsonSerializer.Deserialize("{\"key\":\"sample\"}", rpc.SettingsReadParams)
    let outgoing = JsonSerializer.Deserialize("{\"index\":7}", rpc.Outgoing_SettingsRead_Params)
    let ordinary = JsonSerializer.Deserialize("{\"note\":\"distinct\"}", rpc.OutgoingSettingsReadParams)
    Check(incoming.Key == "sample" && outgoing.Index == 7 && ordinary.Note == "distinct",
          "shared types do not take names from ordinary wire methods")
}

class CancellationRecorder : ICancelRequestHandler {
    public var Id JsonElement = default(JsonElement)

    public func CancelRequestAsync(parameters Outgoing_CancelRequest_Params, token CancellationToken) Task {
        Id = parameters.Id
        return Task.CompletedTask
    }
}

class RecordingTransport : IContractRpcTransport {
    public var LastMethod string = ""
    public var Id string = ""
    public var Parameters JsonElement = default(JsonElement)
    public var Notification string = ""
    public var CancelId string? = nil
    public var Registered string = ""
    public var Session string? = nil
    public var Callback Func[JsonElement, CancellationToken, Task[JsonElement]]? = nil
    public var CancelOnReturn CancellationTokenSource? = nil
    public var ReplyJson string = "{}"
    public let Response TaskCompletionSource[JsonElement] = TaskCompletionSource[JsonElement]()

    public func RequestAsync(id string, method string, parameters JsonElement) Task[JsonElement] {
        Id = id
        LastMethod = method
        Parameters = parameters
        if method == "session.send" {
            return Response.Task
        }
        let done = Task.FromResult(JsonElement.Parse(ReplyJson))
        if let cancel = CancelOnReturn {
            cancel.Cancel()
        }
        return done
    }

    public func Notify(method string, parameters JsonElement) {
        Notification = method
        CancelId = parameters.GetProperty("id").GetString()
    }

    public func Register(method string, sessionId string?, callback Func[JsonElement, CancellationToken, Task[JsonElement]]) {
        Registered = method
        Session = sessionId
        Callback = callback
    }
}

class Handlers : IProviderTokenHandler, IHostHandler, ISessionHandler, IGlobalSessionHandler, IInternalProviderTokenHandler {
    public var Message string? = nil

    public func AcquireAsync(parameters ProviderTokenAcquireParams, token CancellationToken) Task[ProviderTokenAcquireResult?] {
        return Task.FromResult[ProviderTokenAcquireResult?](
            if parameters.SessionId == "" { nil } else { ProviderTokenAcquireResult{Token: "for-" + parameters.SessionId} }
        )
    }

    public func EventAsync(parameters HostEventParams, token CancellationToken) Task {
        Message = parameters.Message
        return Task.CompletedTask
    }

    public func EventAsync(parameters SessionEventParams, token CancellationToken) Task {
        Message = "session-" + parameters.SessionId
        return Task.CompletedTask
    }

    public func LifecycleAsync(parameters SessionLifecycleParams, token CancellationToken) Task {
        Message = parameters.State
        return Task.CompletedTask
    }

    public func InspectAsync(parameters ProviderTokenInspectParams, token CancellationToken) Task {
        Message = "internal-" + parameters.SessionId
        return Task.CompletedTask
    }
}

class CancelDuringRead : JsonConverter[SessionSendResult] {
    private let cancel CancellationTokenSource

    public init(cancel CancellationTokenSource) {
        this.cancel = cancel
    }

    public override func Read(ref reader Utf8JsonReader, typeToConvert Type, options JsonSerializerOptions) SessionSendResult {
        cancel.Cancel()
        reader.Skip()
        return SessionSendResult{MessageId: "settled"}
    }

    public override func Write(writer Utf8JsonWriter, value SessionSendResult, options JsonSerializerOptions) {
        throw NotSupportedException()
    }
}

func CheckSettledCancellation() {
    using let immediate = CancellationTokenSource()
    let transport = RecordingTransport{CancelOnReturn: immediate}
    let _ = ServerRpcProxy(transport).PreviewAsync(immediate.Token).GetAwaiter().GetResult()
    Check(immediate.IsCancellationRequested && transport.Notification == "", "synchronously completed request was cancelled")

    using let decoding = CancellationTokenSource()
    let options = JsonSerializerOptions()
    options.Converters.Add(CancelDuringRead(decoding))
    let context = RpcJsonContext(options)
    let pending = ContractWire.RequestAsync(transport, "session.send", default(JsonElement), context.SessionSendResult, decoding.Token)
    transport.Response.SetResult(JsonElement.Parse("{}"))
    let result = pending.GetAwaiter().GetResult()
    Check(result.MessageId == "settled" && decoding.IsCancellationRequested && transport.Notification == "", "cancellation during decode")
}

func CheckSessionChoices() {
    let info = RpcJsonContext.Default.SessionChooseParams
    let transport = RecordingTransport()
    let proxy = SessionRpcProxy(transport, "bound")
    for fields in []string{"\"kind\":\"first\",\"label\":\"example\"", "\"kind\":\"second\",\"count\":2",
                           "\"kind\":\"later\",\"payload\":{\"\\ud800\":1.25e+1}"} {
        let wire = "{\"requestId\":\"request\",\"caller\":\"fixture\",\"sessionId\":\"before\",$fields}"
        let parameters = JsonSerializer.Deserialize(wire, info)
        let before = JsonSerializer.Serialize(parameters, info)
        let _ = proxy.ChooseAsync(parameters, CancellationToken.None).GetAwaiter().GetResult()
        Check(transport.Parameters.GetProperty("sessionId").GetString() == "bound", "bound union session")
        Check(transport.Parameters.GetProperty("requestId").GetString() == "request", "preserved shared union member")
        Check(transport.Parameters.GetProperty("caller").GetString() == "fixture", "preserved reference sibling")
        Check(JsonSerializer.Serialize(parameters, info) == before, "union caller params unchanged")
        if parameters is UnknownSessionChooseParams {
            Check(transport.Parameters.GetProperty("payload").GetRawText() == "{\"\\ud800\":1.25e+1}", "preserved opaque variant")
        } else if parameters is SessionChooseParamsFirst {
            Check(transport.Parameters.GetProperty("label").GetString() == "example", "preserved first variant")
        } else {
            Check(transport.Parameters.GetProperty("count").GetInt32() == 2, "preserved second variant")
        }
    }
}

func CheckComposedSessionBinding() {
    let rpc = RpcJsonContext.Default
    let transport = RecordingTransport()
    let proxy = SessionRpcProxy(transport, "bound")
    let wire = "{\"sessionId\":\"before\",\"note\":\"sample\",\"extra\":7}"
    let raw = JsonSerializer.Deserialize(wire, rpc.SessionMixedParams)
    let _ = proxy.MixedAsync(raw, CancellationToken.None).GetAwaiter().GetResult()
    let bound = "{\"sessionId\":\"bound\",\"note\":\"sample\",\"extra\":7}"
    Check(transport.Parameters.GetRawText() == bound && raw.Value.GetRawText() == wire,
          "raw object params bind session without mutating caller data")
    let typed = JsonSerializer.Deserialize(wire, rpc.SessionNarrowedParams)
    let _ = proxy.NarrowedAsync(typed, CancellationToken.None).GetAwaiter().GetResult()
    Check(transport.Parameters.GetRawText() == bound && typed.SessionId == "before", "narrowed params use typed binding")
    try {
        let scalar = JsonSerializer.Deserialize("\"text\"", rpc.SessionMixedParams)
        let _ = proxy.MixedAsync(scalar, CancellationToken.None).GetAwaiter().GetResult()
        Check(false, "non-object params must not reach session transport")
    } catch (error JsonException) {
        Check(error.Message.Contains("session parameter object") && transport.LastMethod == "session.narrowed",
              "targeted session binding failure")
    }
}

func CheckNullableSessionIdBinding() {
    let info = RpcJsonContext.Default.SessionNullableIdParams
    let transport = RecordingTransport()
    let proxy = SessionRpcProxy(transport, "bound\"id")
    for wire in []string{"{\"sessionId\":null,\"note\":\"sample\"}", "{\"note\":\"sample\"}"} {
        let parameters = JsonSerializer.Deserialize(wire, info)
        let _ = proxy.NullableIdAsync(parameters, CancellationToken.None).GetAwaiter().GetResult()
        Check(transport.Parameters.GetProperty("sessionId").GetString() == "bound\"id" &&
              transport.Parameters.GetProperty("note").GetString() == "sample" &&
              JsonSerializer.Serialize(parameters, info) == wire,
              "typed proxy binds a canonical string without mutating nullable input")
    }
}

func CheckProjectedSessionBinding() {
    let info = RpcJsonContext.Default.SessionProjectedParams
    let wire = "{\"note\":\"sample\",\"sessionId\":\"before\",\"extra\":7}"
    let parameters = JsonSerializer.Deserialize(wire, info)
    let transport = RecordingTransport()
    let _ = SessionRpcProxy(transport, "bound").ProjectedAsync(parameters, CancellationToken.None).GetAwaiter().GetResult()
    Check(transport.LastMethod == "session.projected" &&
          transport.Parameters.GetProperty("sessionId").GetString() == "bound" &&
          transport.Parameters.GetProperty("note").GetString() == "sample" &&
          transport.Parameters.GetProperty("extra").GetInt32() == 7 &&
          !transport.Parameters.TryGetProperty("phantom", out _) &&
          JsonSerializer.Serialize(parameters, info) == wire, "projected params bind only emitted fields without mutating caller data")

    let bare = SessionBareNullableParams{SessionId: "before", Note: "sample"}
    let _ = SessionRpcProxy(transport, "bound").BareNullableAsync(bare, CancellationToken.None).GetAwaiter().GetResult()
    Check(transport.LastMethod == "session.bareNullable" &&
          transport.Parameters.GetProperty("sessionId").GetString() == "bound" &&
          transport.Parameters.GetProperty("note").GetString() == "sample" &&
          !transport.Parameters.TryGetProperty("phantom", out _) &&
          bare.SessionId == "before", "bare nullable params bind from the emitted object arm")
}

func CheckProjectedRawSessionBinding() {
    let parameters = SessionProjectedRawIdParams{Note: "sample"}
    parameters.AdditionalProperties.Add("sessionId", JsonElement.Parse("\"extension\""))
    parameters.AdditionalProperties.Add("extra", JsonElement.Parse("7"))
    let transport = RecordingTransport()
    let _ = SessionRpcProxy(transport, "bound\"id").ProjectedRawIdAsync(parameters, CancellationToken.None).GetAwaiter().GetResult()
    Check(transport.LastMethod == "session.projectedRawId" &&
          transport.Parameters.GetProperty("sessionId").GetString() == "bound\"id" &&
          transport.Parameters.GetProperty("note").GetString() == "sample" &&
          transport.Parameters.GetProperty("extra").GetInt32() == 7 &&
          transport.Parameters.EnumerateObject().Count() == 3 &&
          parameters.SessionId.ValueKind == JsonValueKind.Undefined &&
          parameters.AdditionalProperties["sessionId"].GetString() == "extension",
          "projected raw session ID is bound before serialization without changing the caller")
}

func CheckNullableResults() {
    let transport = RecordingTransport{ReplyJson: "null"}
    let proxy = ServerRpcProxy(transport)
    let none = CancellationToken.None
    Check(proxy.PeekAsync(none).GetAwaiter().GetResult() == nil, "nullable object result")
    Check(proxy.LabelAsync(none).GetAwaiter().GetResult() == nil, "nullable string result")
    Check(proxy.ItemsAsync(none).GetAwaiter().GetResult() == nil, "nullable array result")
    transport.ReplyJson = "{\"message\":\"example\"}"
    Check(proxy.PeekAsync(none).GetAwaiter().GetResult()!!.Message == "example", "non-null object result")
    transport.ReplyJson = "\"example\""
    Check(proxy.LabelAsync(none).GetAwaiter().GetResult()!!.Value == "example", "non-null string result")
    transport.ReplyJson = "[\"example\"]"
    Check(proxy.ItemsAsync(none).GetAwaiter().GetResult()!!.Value.Single() == "example", "non-null array result")
    ClientRpcHandlers.RegisterProviderToken(transport, "bound", Handlers())
    let reply = transport.Callback!!.Invoke(JsonElement.Parse("{\"sessionId\":\"\"}"), none).GetAwaiter().GetResult()
    Check(reply.ValueKind == JsonValueKind.Null, "nullable callback reply")
}

func CheckTransport() {
    let transport = RecordingTransport()
    let none = CancellationToken.None
    // Deliberately unsuppressed. A compiler that starts enforcing the attribute
    // will fail this build and require a conscious update to the toolchain ADR.
    let _ = ServerRpcProxy(transport).PreviewAsync(none).GetAwaiter().GetResult()
    Check(transport.LastMethod == "preview" && transport.Parameters.ValueKind == JsonValueKind.Undefined, "unsuppressed call")
    let _ = InternalServerRpcProxy(transport).HiddenAsync(none).GetAwaiter().GetResult()
    Check(transport.LastMethod == "hidden", "internal server proxy")
    let hidden = JsonSerializer.Deserialize("{\"sessionId\":\"caller\",\"additionalProperties\":7,\"label\":\"sample\"}",
                                            RpcJsonContext.Default.SessionHiddenParams)
    let authoredCount int64? = hidden.AdditionalProperties
    let _ = InternalSessionRpcProxy(transport, "bound").HiddenAsync(hidden, none).GetAwaiter().GetResult()
    Check(authoredCount == 7 && hidden.SessionId == "caller" && transport.LastMethod == "session.hidden" &&
          transport.Parameters.GetRawText() == "{\"sessionId\":\"bound\",\"additionalProperties\":7,\"label\":\"sample\"}",
          "internal session proxy copies both the authored member and the renamed extension bag")
    using let completed = CancellationTokenSource()
    let _ = SessionRpcProxy(transport, "bound").HistoryReadAsync(SessionHistoryReadParams(), completed.Token).GetAwaiter().GetResult()
    completed.Cancel()
    Check(transport.Notification == "", "completed request retained a cancellation hook")
    using let cancel = CancellationTokenSource()
    let parameters = SessionSendParams{SessionId: "wrong", Prompt: "hello"}
    parameters.AdditionalProperties.Add("custom", JsonElement.Parse("42"))
    parameters.AdditionalProperties.Add("sessionId", JsonElement.Parse("\"wrong\""))
    let pending = SessionRpcProxy(transport, "bound").SendAsync(parameters, cancel.Token)
    Check(transport.LastMethod == "session.send" && transport.Parameters.GetRawText() == "{\"sessionId\":\"bound\",\"prompt\":\"hello\",\"custom\":42}", "bound request")
    Check(parameters.SessionId == "wrong" && parameters.AdditionalProperties.Count == 2, "caller params mutated")
    cancel.Cancel()
    Check(transport.Notification == "$/cancelRequest" && transport.Id != "" && transport.CancelId == transport.Id, "request cancellation")
    try {
        let _ = pending.GetAwaiter().GetResult()
        throw InvalidOperationException("Expected cancellation")
    } catch (OperationCanceledException) { }
    let handlers = Handlers()
    ClientRpcHandlers.RegisterProviderToken(transport, "bound", handlers)
    Check(transport.Registered == "providerToken.acquire" && transport.Session == "bound", "session registration")
    let reply = transport.Callback!!.Invoke(JsonElement.Parse("{\"sessionId\":\"bound\"}"), none).GetAwaiter().GetResult()
    Check(reply.GetProperty("token").GetString() == "for-bound", "session dispatch")
    ClientRpcHandlers.RegisterHost(transport, handlers)
    Check(transport.Registered == "host.event" && transport.Session == nil, "global registration")
    let _ = transport.Callback!!.Invoke(JsonElement.Parse("{\"message\":\"ok\"}"), none).GetAwaiter().GetResult()
    Check(handlers.Message == "ok", "global dispatch")
    let callback = JsonElement.Parse("{\"sessionId\":\"bound\"}")
    ClientRpcHandlers.RegisterSession(transport, "bound", handlers)
    let _ = transport.Callback!!.Invoke(callback, none).GetAwaiter().GetResult()
    Check(transport.Registered == "session.event" && transport.Session == "bound" && handlers.Message == "session-bound", "scoped session callback")
    ClientRpcHandlers.RegisterGlobalSession(transport, handlers)
    let _ = transport.Callback!!.Invoke(JsonElement.Parse("{\"state\":\"ready\"}"), none).GetAwaiter().GetResult()
    Check(transport.Registered == "session.lifecycle" && transport.Session == nil && handlers.Message == "ready", "global session callback")
    ClientRpcHandlers.RegisterInternalProviderToken(transport, "bound", handlers)
    let _ = transport.Callback!!.Invoke(callback, none).GetAwaiter().GetResult()
    Check(transport.Registered == "providerToken.inspect" && handlers.Message == "internal-bound", "internal callback")
}

func Main() {
    CheckLiteralDefaults()
    CheckInvoice()
    CheckMaps()
    CheckNullableShapes()
    CheckNullableProjection()
    CheckScopedNulls()
    CheckMixedTypes()
    CheckConditionalTags()
    CheckNullableMoney()
    CheckNullRequestId()
    CheckObjectComposition()
    CheckOverlappingDeclarations()
    CheckNamedAndMapAlternatives()
    CheckClosedPatternAlternatives()
    CheckPatternAdmittedData()
    CheckComposedKindUnion()
    CheckDecimalAliases()
    CheckRecursiveShapes()
    CheckUnions()
    CheckEventObjectClosure()
    CheckTaggedEventPayloads()
    CheckReferenceSiteUnions()
    CheckTables()
    CheckCancellationDirections()
    CheckDirectionalTypeNames()
    CheckSettledCancellation()
    CheckSessionChoices()
    CheckComposedSessionBinding()
    CheckNullableSessionIdBinding()
    CheckProjectedSessionBinding()
    CheckProjectedRawSessionBinding()
    CheckNullableResults()
    CheckTransport()
    Console.WriteLine("contract fixture passed")
}
