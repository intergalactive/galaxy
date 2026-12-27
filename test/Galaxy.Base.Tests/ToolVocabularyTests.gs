package Galaxy.Base.Tests

import Galaxy.Base.Protocol
import Galaxy.Base.Strings
import Galaxy.Base.Tests.Protocol
import Galaxy.Runtime.Tools
import Galaxy.Testing.Common
import System
import System.Collections.Generic
import System.IO
import System.Text.Json
import Xunit

public class ToolVocabularyTests {
    @Theory
    @InlineData("{\"name\":\"sample\",\"runtimeManagedDefer\":true}", "{\"type\":\"object\",\"properties\":{}}")
    @InlineData("{\"name\":\"sample\",\"parameters\":null}", "{\"type\":\"object\",\"properties\":{}}")
    @InlineData("{\"name\":\"sample\",\"parameters\":\"not a schema\"}", nil)
    @InlineData("{\"name\":\"sample\",\"parameters\":[]}", nil)
    @InlineData("{\"name\":\"sample\",\"parameters\":{\"properties\":{\"z\":{},\"a\":{}},\"type\":\"object\"}}",
                "{\"properties\":{\"z\":{},\"a\":{}},\"type\":\"object\"}")
    public func ExternalProjectionDefaultsSchemaAndDoesNotTrustClientDeferral(definition string, schema string?) {
        using let json = JsonDocument.Parse(definition)
        if schema == nil {
            let error = Assert.Throws[JsonException](() -> ToolMetadata.FromExternal(json.RootElement))
            Assert.Equal("Tool parameters must be a JSON object.", error.Message)
            return
        }
        let entry = ToolMetadata.FromExternal(json.RootElement)
        Assert.Equal(ToolSource.External, entry.Source)
        Assert.Equal("external", entry.Value.GetProperty("source").GetString())
        Assert.Equal(schema, entry.Value.GetProperty("input_schema").GetRawText())
        Assert.False(entry.Value.TryGetProperty("runtimeManagedDefer", out let _))
    }

    @Theory
    @InlineData("metadata",
        "{\"runtimeManagedDefer\":true,\"RuntimeManagedDefer\":false,\"keep\":[{\"RUNTIMEMANAGEDDEFER\":true,\"value\":1}]}",
        "{\"keep\":[{\"value\":1}]}")
    @InlineData("namespace", "{\"name\":\"client\",\"description\":\"Client tools\",\"RuntimeManagedDefer\":true}",
        "{\"name\":\"client\",\"description\":\"Client tools\"}")
    public func ClientProjectionStripsNestedRuntimeDeferralExceptInSchemas(field string, input string, expected string) {
        using let json = JsonDocument.Parse(
            "{\"name\":\"sample\",\"source\":\"external\",\"runtimeManagedDefer\":true,\"RuntimeManagedDefer\":false," +
            "\"$field\":$input," +
            "\"parameters\":{\"properties\":{\"runtimeManagedDefer\":{\"type\":\"boolean\"}},\"type\":\"object\"}}")
        let client = ToolMetadata.FromExternal(json.RootElement).Value
        Assert.False(client.TryGetProperty("runtimeManagedDefer", out let _lower))
        Assert.False(client.TryGetProperty("RuntimeManagedDefer", out let _upper))
        Assert.Equal(expected, client.GetProperty(field).GetRawText())
        Assert.Equal("boolean", client.GetProperty("input_schema").GetProperty("properties")
            .GetProperty("runtimeManagedDefer").GetProperty("type").GetString())
    }

    @Fact
    public func ExternalProjectionPreservesEscapedCodeUnitsInSchemaAndMetadata() {
        using let json = JsonDocument.Parse(
            "{\"name\":\"sample\",\"parameters\":{\"type\":\"object\",\"description\":\"\\uD800\"}," +
            "\"metadata\":{\"keep\":[{\"RuntimeManagedDefer\":true,\"value\":\"\\uDC00\"}]}}")
        let entry = ToolMetadata.FromExternal(json.RootElement).Value
        Assert.Equal("\"\\uD800\"", entry.GetProperty("input_schema").GetProperty("description").GetRawText())
        Assert.Equal("{\"keep\":[{\"value\":\"\\uDC00\"}]}", entry.GetProperty("metadata").GetRawText())
    }

    @Theory
    @InlineData("{\"nested\":[{\"\\uD800\":\"kept\",\"RUNTIME\\u004DanagedDefer\":true,\"\\u0061\":1e0}]}",
        "{\"nested\":[{\"\\uD800\":\"kept\",\"\\u0061\":1e0}]}")
    @InlineData("{\"runtimeManagedDefer\":{\"\\uDC00\":true},\"nested\":[{\"\\udc00\\ud800\":null}]}",
        "{\"nested\":[{\"\\udc00\\ud800\":null}]}")
    public func ExternalProjectionCopiesRawMetadataKeysWhileRemovingDeferral(input string, expected string) {
        using let json = JsonDocument.Parse("{\"name\":\"sample\",\"metadata\":" + input + "}")
        let entry = ToolMetadata.FromExternal(json.RootElement).Value
        Assert.Equal(expected, entry.GetProperty("metadata").GetRawText())
    }

    @Fact
    public func ExternalProjectionAcceptsMetadataBeyondDefaultJsonDepth() {
        let nested = String('[', 70) + "{\"RUNTIMEMANAGEDDEFER\":true,\"value\":\"\\uD800\"}" + String(']', 70)
        using let json = JsonDocument.Parse("{\"name\":\"sample\",\"metadata\":{\"nested\":" + nested + "}}",
            JsonDocumentOptions{MaxDepth: Limits.MaxJsonNestingDepth})
        let entry = ToolMetadata.FromExternal(json.RootElement).Value
        let expected = nested.Replace("\"RUNTIMEMANAGEDDEFER\":true,", "", StringComparison.Ordinal)
        Assert.Equal(expected, entry.GetProperty("metadata").GetProperty("nested").GetRawText())
    }

    @Fact
    public func TrustedRuntimeRehydrationPreservesRuntimeDeferral() {
        using let stored = JsonDocument.Parse("{\"name\":\"sample\",\"source\":\"external\",\"runtimeManagedDefer\":true}")
        let runtime = ToolMetadata.RehydrateTrustedRuntime(stored.RootElement)
        Assert.Equal(ToolSource.External, runtime.Source)
        Assert.True(runtime.Value.GetProperty("runtimeManagedDefer").GetBoolean())
    }

    @Fact
    public func BuiltinFreeformProjectsGrammarWithoutParameters() {
        let entry = ToolMetadata.FromBuiltin(BuiltinToolDescriptor("apply_patch", "Apply edits", false, true,
            Instructions: "Use a patch.", IsCustom: true, Grammar: ToolGrammar("start: /.+/")))
        Assert.Equal(ToolSource.Builtin, entry.Source)
        Assert.Equal("custom", entry.Value.GetProperty("type").GetString())
        Assert.Equal("Use a patch.", entry.Value.GetProperty("instructions").GetString())
        let grammar = entry.Value.GetProperty("format")
        Assert.Equal("grammar", grammar.GetProperty("type").GetString())
        Assert.Equal("lark", grammar.GetProperty("syntax").GetString())
        Assert.Equal("start: /.+/", grammar.GetProperty("definition").GetString())
        Assert.False(entry.Value.TryGetProperty("input_schema", out let _))
        using let runtime = JsonDocument.Parse("{\"name\":\"view\"}")
        Assert.Equal("builtin", ToolMetadata.RehydrateTrustedRuntime(runtime.RootElement).Value.GetProperty("source").GetString())
    }

    @Theory
    @InlineData("builtin", "edit", "", true)
    @InlineData("builtin", "lsp", "rename", true)
    @InlineData("builtin", "lsp", "hover", false)
    @InlineData("external", "edit", "", false)
    @InlineData("mcp", "run_program", "", false)
    public func EditClassExcludesNonRuntimeEffects(source string, name string, operation string, expected bool) {
        Assert.Equal(expected, EditClass.Contains(Enum.Parse[ToolSource](source, true), name, operation))
    }

    @Fact
    public func DuplicateIdsDispatchEveryOccurrenceWithoutPreapproval() {
        using let function = JsonDocument.Parse(
            "{\"id\":\"same\",\"type\":\"function\",\"function\":{\"name\":\"first\",\"arguments\":\"{}\"}}")
        using let custom = JsonDocument.Parse(
            "{\"id\":\"same\",\"type\":\"custom\",\"custom\":{\"name\":\"second\",\"input\":\"raw\"}," +
            "\"caller\":{\"type\":\"program\",\"callerId\":\"parent\"}}")
        let calls = []ToolCall{ToolCall.Read(function.RootElement), ToolCall.Read(custom.RootElement)}
        let dispatched = List[ToolCall]()
        let phase = ToolPhaseSequencer.Invoke(calls, planned -> {
            Assert.True(planned.HasDuplicateId)
            dispatched.Add(planned.Call)
            return ToolExecutionEnvelope(0, planned.Call, ToolResult(planned.Call.Input.Name!!, ToolResultType.Success))
        })
        Assert.Equal(2, dispatched.Count)
        Assert.Same(calls[0], dispatched[0])
        Assert.Same(calls[1], dispatched[1])
        Assert.Equal("{}", Assert.IsType[FunctionInput](dispatched[0].Input).Arguments)
        Assert.Equal("raw", Assert.IsType[CustomInput](dispatched[1].Input).Input)
        Assert.Equal("parent", dispatched[1].Caller?.CallerId)
        Assert.Equal(2, phase.Executions.Count)
        Assert.Equal("first", phase.Executions[0].ToolResult.TextResultForLlm)
        Assert.Equal("second", phase.Executions[1].ToolResult.TextResultForLlm)
    }

    @Theory
    @InlineData("{\"id\":\"call\",\"type\":\"function\",\"function\":{\"arguments\":{}}}")
    @InlineData("{\"id\":\"call\",\"type\":\"custom\",\"custom\":{\"name\":\" \",\"input\":null}}")
    @InlineData("{\"id\":\"call\",\"type\":\"function\"}")
    public func UnresolvableNameFailsWithoutDispatching(input string) {
        using let json = JsonDocument.Parse(input)
        let calls = []ToolCall{ToolCall.Read(json.RootElement)}
        let phase = ToolPhaseSequencer.Invoke(calls, _ -> {
            throw InvalidOperationException("Nameless calls must not dispatch.")
        })
        let result = Assert.Single(phase.Executions).ToolResult
        Assert.Equal(ToolResultType.Failure, result.ResultType)
        Assert.Equal("Tool call has no resolvable name (missing function.name / custom.name).", result.TextResultForLlm)
        Assert.Equal(InterfaceStrings.Format("SX-027"), result.TextResultForLlm)
    }

    @Theory
    @InlineData("function", "arguments", "\"arguments\":{},")
    @InlineData("function", "arguments", "")
    @InlineData("custom", "input", "\"input\":null,")
    @InlineData("custom", "input", "\"input\":42,")
    public func NamedCallsRejectMalformedInputBeforeDispatch(kind string, field string, payload string) {
        using let json = JsonDocument.Parse("{\"id\":\"call\",\"type\":\"" + kind + "\",\"" + kind +
            "\":{" + payload + "\"name\":\"edit\"}}")
        let error = Assert.Throws[JsonException](() -> ToolCall.Read(json.RootElement))
        Assert.Equal("Expected $field to be a string.", error.Message)
    }

    @Fact
    public func ToolCatalogUsesExactTextsAndNamesTheirOwners() {
        let entries = []StringEntry{InterfaceStrings.Resolve("SX-021"), InterfaceStrings.Resolve("SX-022"),
            InterfaceStrings.Resolve("SX-023"), InterfaceStrings.Resolve("SX-025"), InterfaceStrings.Resolve("SX-027"),
            InterfaceStrings.Resolve("SX-028"), InterfaceStrings.Resolve("SX-029"), InterfaceStrings.Resolve("SX-060")}
        let expected = [][]string{
            []string{"Use view_range=[<next>, ...] to continue reading. In your next response, you may batch this with other view calls. File has at least <n> lines."},
            []string{"Line <k> truncated after <b> bytes. Use other tools to examine the rest of this line."},
            []string{"External tool \"<name>\" conflicts with a built-in tool of the same name. Set overridesBuiltInTool: true to explicitly override it."},
            []string{"Disabled tools: <names>", "Unknown tool name in the <list>: \"<entry>\"",
                "Unknown tool name in defaultAgent.excludedTools: \"<entry>\""},
            []string{"Tool call has no resolvable name (missing function.name / custom.name)."},
            []string{"Expected JSON object but got <kind>"},
            []string{"Waiting up to <seconds> second<s> for command output"},
            []string{"\"<field>\": Required", "\"<field>\": Expected <type>, received <type>",
                "input: Expected object, received <type>"}
        }
        let owners = []string{"121", "121", "88", "77", "74", "83", "115", "83"}
        using let catalogMap = JsonDocument.Parse(File.ReadAllText(Path.Combine(RepoPaths.FindRepoRoot(), "strings", "strings.map.json")))
        for i in 0 ... entries.Length {
            Assert.Equal[string](expected[i], entries[i].Patterns)
            let mapping = catalogMap.RootElement.GetProperty(entries[i].Id)
            Assert.Equal("P03." + owners[i], mapping.GetProperty("sliceId").GetString())
            Assert.Equal("Galaxy.Base.Tests", mapping.GetProperty("testAssembly").GetString())
            let typeName = if entries[i].Id == "SX-025" { typeof(SessionKernelTests).FullName }
                else { typeof(ToolVocabularyTests).FullName }
            Assert.Equal(typeName, mapping.GetProperty("testType").GetString())
            let test = switch entries[i].Id {
                case "SX-025": nameof(SessionKernelTests.ReportsUnknownToolEntryOnceAsEphemeralConfiguration)
                case "SX-027": nameof(UnresolvableNameFailsWithoutDispatching)
                default: nameof(ToolCatalogUsesExactTextsAndNamesTheirOwners)
            }
            Assert.Equal(test, mapping.GetProperty("testMethod").GetString())
        }
        Assert.Equal("\"item\": Expected string, received number",
            entries[7].Format(1, []StringSlot{StringSlot("field", "item"), StringSlot("type", "string"),
                                            StringSlot("received type", "number")}))
    }
}
