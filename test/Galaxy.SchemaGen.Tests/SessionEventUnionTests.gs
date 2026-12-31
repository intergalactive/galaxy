package Galaxy.SchemaGen.Tests

import Galaxy.Contracts
import Galaxy.Testing.Common
import Galaxy.Tools.SchemaGen
import Json.Schema
import System
import System.Collections.Generic
import System.IO
import System.Linq
import System.Reflection
import System.Text.Json
import System.Text.Json.Nodes
import System.Threading.Tasks
import Xunit

public class SessionEventUnionTests {
    private const EventId string = "f0a8eefa-a7c0-4b1c-8e41-77bc2e8f241d"
    private const ParentId string = "11111111-2222-4333-8444-555555555555"
    private const SessionId string = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"
    private const Timestamp string = "2026-12-17T05:06:07.008Z"

    private func EnvelopeJson(tag string, dataJson string, ephemeral bool?) string {
        let eph = if let flag = ephemeral {
            if flag { ",\"ephemeral\":true" } else { ",\"ephemeral\":false" }
        } else {
            ""
        }
        return "{\"type\":\"$tag\",\"data\":$dataJson${eph},\"id\":\"$EventId\",\"timestamp\":\"$Timestamp\",\"parentId\":null}"
    }

    private func AllGoldenPairs() []Tuple[string, string, string] {
        return []Tuple[string, string, string]{
            Tuple.Create(
                "assistant.turn_start",
                EnvelopeJson("assistant.turn_start", "{\"turnId\":\"0\"}", nil),
                EnvelopeJson("assistant.turn_start", "{\"turnId\":\"4\",\"model\":\"model\",\"interactionId\":\"run\",\"agentMode\":\"plan\",\"phase\":\"toolFollowUp\",\"effort\":\"medium\"}", nil)
            ),
            Tuple.Create(
                "assistant.turn_end",
                EnvelopeJson("assistant.turn_end", "{\"turnId\":\"0\"}", nil),
                EnvelopeJson("assistant.turn_end", "{\"turnId\":\"4\",\"model\":\"model\",\"parentToolCallId\":\"tool\"}", nil)
            ),
            Tuple.Create(
                "assistant.usage",
                EnvelopeJson("assistant.usage", "{\"model\":\"model\"}", true),
                EnvelopeJson("assistant.usage",
                    "{\"model\":\"model\",\"inputTokens\":16,\"outputTokens\":0,\"cacheReadTokens\":2,\"cacheWriteTokens\":3," +
                    "\"timings\":{\"prefillMs\":12.5},\"phase\":\"turnStart\",\"interactionType\":\"conversation-user\"," +
                    "\"apiCallId\":\"call\",\"providerCallId\":\"request\",\"finishReason\":\"stop\"}", true)
            ),
            Tuple.Create(
                "session.start",
                EnvelopeJson(
                    "session.start",
                    "{\"sessionId\":\"$SessionId\",\"version\":1,\"producer\":\"galaxy\",\"galaxyVersion\":\"0.1.0\",\"startTime\":\"$Timestamp\"}",
                    nil
                ),
                EnvelopeJson(
                    "session.start",
                    "{\"sessionId\":\"$SessionId\",\"version\":1,\"producer\":\"galaxy\",\"galaxyVersion\":\"0.1.0\",\"startTime\":\"$Timestamp\"," +
                    "\"selectedModel\":\"claude-sonnet-4.6\",\"providerId\":\"anthropic\",\"reasoningEffort\":\"high\"," +
                    "\"reasoningEffortModel\":\"claude-sonnet-4.6\",\"reasoningEffortManaged\":true,\"reasoningSummary\":\"detailed\"," +
                    "\"verbosity\":\"medium\",\"contextTier\":\"long_context\",\"contextTierManaged\":false," +
                    "\"context\":{\"cwd\":\"/repo\",\"gitRoot\":\"/repo\",\"repository\":\"org/repo\",\"hostType\":\"github\"," +
                    "\"repositoryHost\":\"github.com\",\"branch\":\"main\",\"headCommit\":\"abc123\",\"baseCommit\":\"def456\",\"pendingGitContext\":false}," +
                    "\"alreadyInUse\":false,\"runtimeInstanceId\":\"rt-1\",\"detachedFromSpawningParentSessionId\":\"$ParentId\"}",
                    nil
                )
            ),
            Tuple.Create(
                "session.resume",
                EnvelopeJson(
                    "session.resume",
                    "{\"resumeTime\":\"$Timestamp\",\"eventCount\":12}",
                    nil
                ),
                EnvelopeJson(
                    "session.resume",
                    "{\"resumeTime\":\"$Timestamp\",\"eventCount\":42,\"eventsFileSizeBytes\":8192,\"sessionWasActive\":true," +
                    "\"continuePendingWork\":true,\"selectedModel\":\"gpt-5.4\",\"providerId\":\"openai\"," +
                    "\"reasoningEffort\":\"medium\",\"reasoningEffortModel\":\"gpt-5.4\",\"reasoningEffortManaged\":false," +
                    "\"reasoningSummary\":\"concise\",\"verbosity\":\"low\",\"contextTier\":null,\"contextTierManaged\":true," +
                    "\"context\":{\"cwd\":\"/work\",\"gitRoot\":\"/work\",\"repository\":\"team/app\",\"hostType\":\"ado\"," +
                    "\"repositoryHost\":\"dev.azure.com\",\"branch\":\"feature\",\"headCommit\":\"111aaa\",\"baseCommit\":\"000bbb\",\"pendingGitContext\":true}," +
                    "\"alreadyInUse\":true,\"runtimeInstanceId\":\"rt-2\"}",
                    nil
                )
            ),
            Tuple.Create(
                "session.shutdown",
                EnvelopeJson(
                    "session.shutdown",
                    "{\"shutdownType\":\"routine\",\"totalApiDurationMs\":1500,\"sessionStartTime\":1797483967008," +
                    "\"codeChanges\":{\"linesAdded\":10,\"linesRemoved\":2,\"filesModified\":[\"src/app.gs\"]}," +
                    "\"modelMetrics\":{\"claude-sonnet-4.6\":{\"requests\":{\"count\":3},\"usage\":{\"input\":1000,\"output\":250,\"cacheRead\":500,\"cacheWrite\":100}}}}",
                    nil
                ),
                EnvelopeJson(
                    "session.shutdown",
                    "{\"shutdownType\":\"error\",\"runtimeInstanceId\":\"rt-9\",\"errorReason\":\"fatal crash\"," +
                    "\"totalApiDurationMs\":9223372036854775807,\"sessionStartTime\":1797483967008," +
                    "\"codeChanges\":{\"linesAdded\":100,\"linesRemoved\":25,\"filesModified\":[\"a.gs\",\"b.gs\"]}," +
                    "\"modelMetrics\":{\"claude-sonnet-4.6\":{\"requests\":{\"count\":5,\"cost\":0.125},\"usage\":{\"input\":5000,\"output\":1200,\"cacheRead\":2000,\"cacheWrite\":300,\"reasoning\":400}}}," +
                    "\"agentMetrics\":{\"main\":{\"requests\":{\"count\":5,\"cost\":0.125},\"usage\":{\"input\":5000,\"output\":1200,\"cacheRead\":2000,\"cacheWrite\":300,\"reasoning\":400}," +
                    "\"modelMetrics\":{\"claude-sonnet-4.6\":{\"requests\":{\"count\":5},\"usage\":{\"input\":5000,\"output\":1200,\"cacheRead\":2000,\"cacheWrite\":300}}}}}," +
                    "\"currentModel\":\"claude-sonnet-4.6\",\"currentTokens\":6200,\"systemTokens\":1200,\"conversationTokens\":4000,\"toolDefinitionsTokens\":1000," +
                    "\"eventsFileSizeBytes\":16384," +
                    "\"accountingSnapshot\":{\"totalApiDurationMs\":9999,\"totalUserRequests\":4," +
                    "\"modelMetrics\":{\"claude-sonnet-4.6\":{\"requests\":{\"count\":5},\"usage\":{\"input\":5000,\"output\":1200,\"cacheRead\":2000,\"cacheWrite\":300}}}," +
                    "\"agentMetrics\":{\"main\":{\"requests\":{\"count\":5}}}," +
                    "\"codeChanges\":{\"linesAdded\":100,\"linesRemoved\":25,\"filesModified\":[\"a.gs\"]},\"snapshotVersion\":2}," +
                    "\"providerModelMetrics\":{\"anthropic/claude-sonnet-4.6\":{\"requests\":{\"count\":5},\"usage\":{\"input\":5000,\"output\":1200,\"cacheRead\":2000,\"cacheWrite\":300}}}," +
                    "\"usageAccountingWatermarks\":{\"$SessionId\":42},\"toolUsageRequestIds\":[\"req-1\",\"req-2\"]}",
                    nil
                )
            ),
            Tuple.Create(
                "session.idle",
                EnvelopeJson("session.idle", "{}", true),
                EnvelopeJson("session.idle", "{\"aborted\":true,\"mode\":\"autopilot\"}", true)
            ),
            Tuple.Create(
                "session.run_settled",
                EnvelopeJson("session.run_settled", "{}", nil),
                EnvelopeJson("session.run_settled", "{\"aborted\":true,\"mode\":\"plan\",\"cut\":true}", nil)
            ),
            Tuple.Create(
                "session.holder_registered",
                EnvelopeJson("session.holder_registered", "{\"runtimeInstanceId\":\"rt-1\",\"shared\":false}", nil),
                EnvelopeJson("session.holder_registered", "{\"runtimeInstanceId\":\"rt-2\",\"shared\":true}", nil)
            ),
            Tuple.Create(
                "assistant.idle",
                EnvelopeJson("assistant.idle", "{}", true),
                EnvelopeJson("assistant.idle", "{\"aborted\":true}", true)
            ),
            Tuple.Create(
                "session.error",
                EnvelopeJson("session.error", "{\"errorType\":\"offline\",\"message\":\"Offline mode refused host.\"}", nil),
                EnvelopeJson(
                    "session.error",
                    "{\"errorType\":\"rate_limit\",\"message\":\"Rate limited by provider.\",\"errorCode\":\"rate_limited\"," +
                    "\"providerErrorCode\":\"429_ramp\",\"providerErrorType\":\"rate_limit_error\",\"providerErrorParam\":\"model\"," +
                    "\"remediation\":\"rewind_conversation\",\"stack\":\"at Provider.Send()\",\"statusCode\":429," +
                    "\"providerCallId\":\"req_abc123\",\"url\":\"https://example.invalid/docs\",\"originatingMessageId\":\"msg-1\"}",
                    nil
                )
            ),
            Tuple.Create(
                "session.warning",
                EnvelopeJson("session.warning", "{\"warningType\":\"execution_target\",\"message\":\"Target unavailable.\"}", nil),
                EnvelopeJson(
                    "session.warning",
                    "{\"warningType\":\"ifc_blocked\",\"message\":\"Prompt blocked by policy.\",\"originatingMessageId\":\"msg-2\"," +
                    "\"url\":\"https://example.invalid/policy\",\"remediation\":\"review_sandbox_policy\"}",
                    nil
                )
            ),
            Tuple.Create(
                "tool.execution_progress",
                EnvelopeJson("tool.execution_progress", "{\"toolCallId\":\"one\",\"progressMessage\":\"running\"}", true),
                EnvelopeJson("tool.execution_progress", "{\"toolCallId\":\"one\",\"progressMessage\":\"running\",\"structuredContent\":{\"done\":1}}", true)
            ),
            Tuple.Create(
                "tool.shell_output",
                EnvelopeJson("tool.shell_output", "{\"toolCallId\":\"one\",\"text\":\"output\",\"sequence\":0}", true),
                EnvelopeJson("tool.shell_output", "{\"toolCallId\":\"one\",\"text\":\"output\",\"sequence\":2,\"stream\":\"stderr\"}", true)
            ),
            Tuple.Create(
                "external_tool.requested",
                EnvelopeJson("external_tool.requested", "{\"requestId\":\"req\",\"sessionId\":\"sid\",\"toolCallId\":\"one\",\"toolName\":\"read\"}", nil),
                EnvelopeJson("external_tool.requested", "{\"requestId\":\"req\",\"sessionId\":\"sid\",\"toolCallId\":\"two\",\"toolName\":\"read\",\"arguments\":{},\"hasHandler\":true,\"providerId\":\"provider\",\"workingDirectory\":\"/work\",\"traceparent\":\"parent\",\"tracestate\":\"state\"}", nil)
            ),
            Tuple.Create(
                "external_tool.completed",
                EnvelopeJson("external_tool.completed", "{\"requestId\":\"req\"}", true),
                EnvelopeJson("external_tool.completed", "{\"requestId\":\"other\"}", true)
            ),
            Tuple.Create(
                "session.info",
                EnvelopeJson("session.info", "{\"infoType\":\"cancellation\",\"message\":\"Cancelled.\"}", nil),
                EnvelopeJson(
                    "session.info",
                    "{\"infoType\":\"model_retry\",\"message\":\"Retrying model call.\",\"url\":\"https://example.invalid/retry\"," +
                    "\"tip\":\"Check connectivity.\",\"responsesReasoning\":{\"model\":\"gpt-5.4\",\"initialEffort\":\"medium\",\"effort\":\"high\"}}",
                    nil
                )
            )
        }
    }

    @Fact
    public func AuthoredEventsRoundTripMinimalAndFullGoldensByteIdentically() {
        let context = SessionEventsJsonContext.Default
        let pairs = AllGoldenPairs()
        Assert.Equal(17, pairs.Length)

        for entry in pairs {
            let tag = entry.Item1
            for wire in []string{entry.Item2, entry.Item3} {
                using let doc = JsonDocument.Parse(wire)
                let validation = SessionEventRecordValidator.ValidatePayload(tag, doc.RootElement.GetProperty("data"))
                Assert.True(validation.IsValid, "Expected valid payload for $tag: ${validation.Reason}")

                let parsed = JsonSerializer.Deserialize(wire, context.SessionEvent)!!
                Assert.Equal(tag, parsed.Type)
                Assert.False(parsed is UnknownSessionEvent)
                Assert.Equal(doc.RootElement.GetProperty("data").GetRawText(), parsed.RawData.GetRawText())
                Assert.Equal(wire, JsonSerializer.Serialize[SessionEvent](parsed, context.SessionEvent))
            }
        }
    }

    @Theory
    @InlineData("assistant.turn_start", "{\"phase\":\"turnStart\"}", "turnId")
    @InlineData("assistant.turn_start", "{\"turnId\":\"0\",\"phase\":\"answer\"}", "phase")
    @InlineData("assistant.turn_end", "{\"turnId\":0}", "turnId")
    @InlineData("assistant.turn_retry", "{\"turnId\":\"0\"}", "reason")
    public func TurnEventsRejectInvalidPayloads(tag string, payload string, field string) {
        let validation = SessionEventRecordValidator.ValidatePayload(tag, JsonElement.Parse(payload))
        Assert.Equal(SessionEventPayloadStatus.Invalid, validation.Status)
        Assert.Contains("data." + field, validation.Reason!!, StringComparison.Ordinal)
    }

    @Fact
    public func UnknownExtensibleEnumValuesRoundTripUnchangedAndValidate() {
        let context = SessionEventsJsonContext.Default
        let cases = []Tuple[string, string]{
            Tuple.Create("session.warning", EnvelopeJson("session.warning", "{\"warningType\":\"future_warning_kind\",\"message\":\"Future warning.\",\"remediation\":\"future_remediation\"}", nil)),
            Tuple.Create("session.error", EnvelopeJson("session.error", "{\"errorType\":\"future_error_kind\",\"message\":\"Future error.\",\"remediation\":\"future_remediation\"}", nil)),
            Tuple.Create("session.info", EnvelopeJson("session.info", "{\"infoType\":\"future_info_kind\",\"message\":\"Future info.\"}", nil))
        }
        for entry in cases {
            let tag = entry.Item1
            let wire = entry.Item2
            using let doc = JsonDocument.Parse(wire)
            let validation = SessionEventRecordValidator.ValidatePayload(tag, doc.RootElement.GetProperty("data"))
            Assert.True(validation.IsValid, "Expected unknown extensible enum on $tag to validate: ${validation.Reason}")
            let parsed = JsonSerializer.Deserialize(wire, context.SessionEvent)!!
            Assert.Equal(wire, JsonSerializer.Serialize[SessionEvent](parsed, context.SessionEvent))
        }

        let warning = Assert.IsType[SessionWarningEvent](JsonSerializer.Deserialize(cases[0].Item2, context.SessionEvent))
        Assert.Equal("future_warning_kind", warning.Data.WarningType!!.Value)
        Assert.Equal("future_remediation", warning.Data.Remediation!!.Value)
    }

    @Fact
    public func GeneratedDiagnosticConstantsMatchCanonicalCatalogAndSchemaExactly() {
        CheckConstants(typeof(SessionErrorType), EventDiagnosticCatalog.ErrorTypes, "SessionErrorType")
        CheckConstants(typeof(SessionWarningType), EventDiagnosticCatalog.WarningTypes, "SessionWarningType")
        CheckConstants(typeof(SessionInfoType), EventDiagnosticCatalog.InfoTypes, "SessionInfoType")
        CheckConstants(typeof(SessionRemediation), EventDiagnosticCatalog.Remediations, "SessionRemediation")

        // Explicit spot checks for catalog entries defined across subsystems.
        Assert.Equal("execution_target", SessionWarningType.ExecutionTarget)
        Assert.Equal("ifc_blocked", SessionWarningType.IfcBlocked)
        Assert.Equal("managed_plugins", SessionWarningType.ManagedPlugins)
        Assert.Equal("autopilot_cap_reached", SessionWarningType.AutopilotCapReached)
        Assert.Equal("model_resolve_style_mismatch", SessionWarningType.ModelResolveStyleMismatch)
        Assert.Equal("cancellation", SessionInfoType.Cancellation)
        Assert.Equal("model_retry", SessionInfoType.ModelRetry)
        Assert.Equal("rate_limit_pause", SessionInfoType.RateLimitPause)
        Assert.Equal("offline", SessionErrorType.Offline)
        Assert.Equal("budget", SessionErrorType.Budget)
        Assert.Equal("model_output", SessionErrorType.ModelOutput)
        Assert.Equal("replay", SessionErrorType.Replay)
        Assert.Equal("model_call", SessionErrorType.ModelCall)
        Assert.Equal("hook", SessionErrorType.Hook)
        Assert.Equal("review_sandbox_policy", SessionRemediation.ReviewSandboxPolicy)
        Assert.Equal("allow_sandbox_outbound", SessionRemediation.AllowSandboxOutbound)
        Assert.Equal("rewind_conversation", SessionRemediation.RewindConversation)
    }

    private func CheckConstants(dtoType Type, catalog []string, definitionName string) {
        let constants = dtoType.GetFields(BindingFlags.Public | BindingFlags.Static | BindingFlags.FlattenHierarchy)
            .Where(f -> f.IsLiteral && !f.IsInitOnly && f.FieldType == typeof(string))
            .Select(f -> cast[string](f.GetRawConstantValue()!!))
            .ToArray()
        Assert.Equal(catalog.Length, constants.Length)
        Assert.Equal(
            HashSet[string](catalog, StringComparer.Ordinal),
            HashSet[string](constants, StringComparer.Ordinal)
        )

        let schemaPath = Path.Combine(RepoPaths.FindRepoRoot(), "schema", "session-events.schema.json")
        using let doc = JsonDocument.Parse(File.ReadAllText(schemaPath))
        let schemaValues = doc.RootElement
            .GetProperty("definitions")
            .GetProperty(definitionName)
            .GetProperty("x-extensible-enum")
            .EnumerateArray()
            .Select(e -> e.GetString()!!)
            .ToArray()
        Assert.Equal(catalog, schemaValues)
    }

    @Theory
    @InlineData("session.start", "SessionStartData")
    @InlineData("session.resume", "SessionResumeData")
    public func LifecycleContextTierMatchesTheClosedNullableSchema(tag string, definition string) {
        let fixtures = AllGoldenPairs()
        let pair = fixtures.Single(entry -> entry.Item1 == tag)
        let payload = JsonNode.Parse(pair.Item2)!!["data"]!!.AsObject()
        let _ = payload.Remove("contextTier")
        Assert.True(SessionEventRecordValidator.ValidatePayload(tag, JsonElement.Parse(payload.ToJsonString())).IsValid)

        let schemaPath = Path.Combine(RepoPaths.FindRepoRoot(), "schema", "session-events.schema.json")
        using let doc = JsonDocument.Parse(File.ReadAllText(schemaPath))
        let values = doc.RootElement.GetProperty("definitions").GetProperty(definition)
            .GetProperty("properties").GetProperty("contextTier").GetProperty("enum")
        for value in values.EnumerateArray() {
            payload["contextTier"] = JsonNode.Parse(value.GetRawText())
            Assert.True(SessionEventRecordValidator.ValidatePayload(tag, JsonElement.Parse(payload.ToJsonString())).IsValid)
        }

        for invalid in []string{"\"huge\"", "42"} {
            payload["contextTier"] = JsonNode.Parse(invalid)
            let result = SessionEventRecordValidator.ValidatePayload(tag, JsonElement.Parse(payload.ToJsonString()))
            Assert.Equal(SessionEventPayloadStatus.Invalid, result.Status)
            Assert.Contains("data.contextTier", result.Reason!!, StringComparison.Ordinal)
        }
    }

    @Fact
    public func RecordValidatorDetectsMissingRequiredWrongTypesAndIgnoresUnknownFields() {
        // session.start missing producer -> Invalid
        let noProducer = SessionEventRecordValidator.ValidatePayload(
            "session.start",
            JsonElement.Parse("{\"sessionId\":\"$SessionId\",\"version\":1,\"galaxyVersion\":\"0.1.0\",\"startTime\":\"$Timestamp\"}")
        )
        Assert.Equal(SessionEventPayloadStatus.Invalid, noProducer.Status)
        Assert.Contains("producer", noProducer.Reason!!, StringComparison.Ordinal)

        // session.start string version -> Invalid
        let stringVersion = SessionEventRecordValidator.ValidatePayload(
            "session.start",
            JsonElement.Parse("{\"sessionId\":\"$SessionId\",\"version\":\"1\",\"producer\":\"galaxy\",\"galaxyVersion\":\"0.1.0\",\"startTime\":\"$Timestamp\"}")
        )
        Assert.Equal(SessionEventPayloadStatus.Invalid, stringVersion.Status)
        Assert.Contains("version", stringVersion.Reason!!, StringComparison.Ordinal)

        // session.start non-integer float version -> Invalid
        let floatVersion = SessionEventRecordValidator.ValidatePayload(
            "session.start",
            JsonElement.Parse("{\"sessionId\":\"$SessionId\",\"version\":1.5,\"producer\":\"galaxy\",\"galaxyVersion\":\"0.1.0\",\"startTime\":\"$Timestamp\"}")
        )
        Assert.Equal(SessionEventPayloadStatus.Invalid, floatVersion.Status)

        // session.start with unknown top-level and nested extra fields -> Valid
        let withExtras = SessionEventRecordValidator.ValidatePayload(
            "session.start",
            JsonElement.Parse("{\"sessionId\":\"$SessionId\",\"version\":1,\"producer\":\"galaxy\",\"galaxyVersion\":\"0.1.0\",\"startTime\":\"$Timestamp\",\"unknownExtra\":true,\"context\":{\"cwd\":\"/repo\",\"extraCtx\":99}}")
        )
        Assert.Equal(SessionEventPayloadStatus.Valid, withExtras.Status)

        // Nested missing required cwd on context -> Invalid
        let badContext = SessionEventRecordValidator.ValidatePayload(
            "session.start",
            JsonElement.Parse("{\"sessionId\":\"$SessionId\",\"version\":1,\"producer\":\"galaxy\",\"galaxyVersion\":\"0.1.0\",\"startTime\":\"$Timestamp\",\"context\":{\"branch\":\"main\"}}")
        )
        Assert.Equal(SessionEventPayloadStatus.Invalid, badContext.Status)
        Assert.Contains("cwd", badContext.Reason!!, StringComparison.Ordinal)

        // Nested map value wrong type in session.shutdown -> Invalid
        let badMetrics = SessionEventRecordValidator.ValidatePayload(
            "session.shutdown",
            JsonElement.Parse("{\"shutdownType\":\"routine\",\"totalApiDurationMs\":1,\"sessionStartTime\":1,\"codeChanges\":{\"linesAdded\":0,\"linesRemoved\":0,\"filesModified\":[]},\"modelMetrics\":{\"m\":{\"requests\":{\"count\":\"bad\"},\"usage\":{\"input\":0,\"output\":0,\"cacheRead\":0,\"cacheWrite\":0}}}}")
        )
        Assert.Equal(SessionEventPayloadStatus.Invalid, badMetrics.Status)
        Assert.Contains("count", badMetrics.Reason!!, StringComparison.Ordinal)

        // Integral decimal 1.0 validates AND binds to Int64; out-of-range integer fails validation.
        let integralDecimal = SessionEventRecordValidator.ValidatePayload(
            "session.start",
            JsonElement.Parse("{\"sessionId\":\"$SessionId\",\"version\":1.0,\"producer\":\"galaxy\",\"galaxyVersion\":\"0.1.0\",\"startTime\":\"$Timestamp\"}")
        )
        Assert.Equal(SessionEventPayloadStatus.Valid, integralDecimal.Status)
        let overflowInt = SessionEventRecordValidator.ValidatePayload(
            "session.start",
            JsonElement.Parse("{\"sessionId\":\"$SessionId\",\"version\":9223372036854775808,\"producer\":\"galaxy\",\"galaxyVersion\":\"0.1.0\",\"startTime\":\"$Timestamp\"}")
        )
        Assert.Equal(SessionEventPayloadStatus.Invalid, overflowInt.Status)

        // Unknown event type -> UnknownType (not Invalid)
        let unknown = SessionEventRecordValidator.ValidatePayload("future.custom", JsonElement.Parse("{\"any\":1}"))
        Assert.Equal(SessionEventPayloadStatus.UnknownType, unknown.Status)
        Assert.False(SessionEventRecordValidator.IsKnownType("future.custom"))
    }

    @Fact
    public func UnknownEventCanBindAndSerializeWithoutAnOriginalRawRecord() {
        let context = SessionEventsJsonContext.Default
        let wire = EnvelopeJson("future.event", "{\"hint\":1}", nil)
        let envelope = JsonSerializer.Deserialize(wire, context.SessionEventEnvelope)!!
        let event = Assert.IsType[UnknownSessionEvent](SessionEvent.FromEnvelope(envelope))
        Assert.Equal(JsonValueKind.Undefined, event.RawElement.ValueKind)
        Assert.Equal("{\"hint\":1}", event.RawData.GetRawText())
        Assert.Equal(JsonSerializer.Serialize(envelope, context.SessionEventEnvelope),
            JsonSerializer.Serialize[SessionEvent](event, context.SessionEvent))
    }

    @Fact
    public func UnknownEventPreservesRawElementAndJsonNodeTransformsWorkOnKnownAndUnknown() {
        let context = SessionEventsJsonContext.Default
        let rawPayload = "{\"nested\":[18446744073709551615,\"\\ud800\",true],\"flag\":false}"
        let wire = EnvelopeJson("future.custom_event", rawPayload, nil)

        let unknown = Assert.IsType[UnknownSessionEvent](JsonSerializer.Deserialize(wire, context.SessionEvent))
        Assert.Equal("future.custom_event", unknown.Type)
        Assert.Equal(rawPayload, unknown.RawData.GetRawText())
        Assert.Equal(wire, unknown.RawElement.GetRawText())
        Assert.Equal(wire, JsonSerializer.Serialize[SessionEvent](unknown, context.SessionEvent))

        // JsonNode transform edits UnknownSessionEvent data and re-serializes cleanly.
        let editedUnknown = Assert.IsType[UnknownSessionEvent](unknown.TransformDataObject(obj -> {
            obj["flag"] = true
            obj["added"] = "transformed"
        }))
        Assert.Equal("future.custom_event", editedUnknown.Type)
        Assert.True(editedUnknown.RawData.GetProperty("flag").GetBoolean())
        Assert.Equal("transformed", editedUnknown.RawData.GetProperty("added").GetString())
        let editedUnknownWire = JsonSerializer.Serialize[SessionEvent](editedUnknown, context.SessionEvent)
        Assert.Contains("\"added\":\"transformed\"", editedUnknownWire, StringComparison.Ordinal)
        Assert.Contains("\"flag\":true", editedUnknownWire, StringComparison.Ordinal)

        // JsonNode transform edits known event data (both RawData and typed Data stay synced).
        let errorWire = EnvelopeJson(
            "session.error",
            "{\"errorType\":\"query\",\"message\":\"Original error\",\"stack\":\"secret-trace\",\"statusCode\":500}",
            nil
        )
        let knownError = Assert.IsType[SessionErrorEvent](JsonSerializer.Deserialize(errorWire, context.SessionEvent))
        Assert.Equal("secret-trace", knownError.RawData.GetProperty("stack").GetString())

        let redacted = Assert.IsType[SessionErrorEvent](knownError.TransformData(node -> {
            let obj = node!!.AsObject()
            let _ = obj.Remove("stack")
            obj["message"] = "Redacted error"
            return obj
        }))
        Assert.Equal("Redacted error", redacted.Data.Message)
        Assert.Null(redacted.Data.Stack)
        Assert.False(redacted.RawData.TryGetProperty("stack", out _))
        let redactedWire = JsonSerializer.Serialize[SessionEvent](redacted, context.SessionEvent)
        Assert.DoesNotContain("secret-trace", redactedWire, StringComparison.Ordinal)
        Assert.Contains("\"message\":\"Redacted error\"", redactedWire, StringComparison.Ordinal)
    }

    @Fact
    public func KnownAndUnknownEventsPreserveUnmodeledFieldsAndKeyOrderAcrossRoundTripAndTransforms() {
        let context = SessionEventsJsonContext.Default

        // (a) Known event with extra unmodeled field preserves it across round-trip AND JsonNode transform.
        let knownWire = EnvelopeJson(
            "session.start",
            "{\"extraBefore\":\"keep\",\"sessionId\":\"$SessionId\",\"version\":1,\"producer\":\"galaxy\",\"galaxyVersion\":\"0.1.0\",\"startTime\":\"$Timestamp\",\"extraNested\":{\"k\":99}}",
            nil
        )
        let startEvent = Assert.IsType[SessionStartEvent](JsonSerializer.Deserialize(knownWire, context.SessionEvent))
        Assert.Equal("galaxy", startEvent.Data.Producer)
        Assert.Equal(knownWire, JsonSerializer.Serialize[SessionEvent](startEvent, context.SessionEvent))

        let editedStart = Assert.IsType[SessionStartEvent](startEvent.TransformDataObject(obj -> {
            obj["producer"] = "galaxy-transformed"
            obj["addedExtra"] = 7
        }))
        Assert.Equal("galaxy-transformed", editedStart.Data.Producer)
        let editedStartWire = JsonSerializer.Serialize[SessionEvent](editedStart, context.SessionEvent)
        Assert.Contains("\"extraBefore\":\"keep\"", editedStartWire, StringComparison.Ordinal)
        Assert.Contains("\"extraNested\":{\"k\":99}", editedStartWire, StringComparison.Ordinal)
        Assert.Contains("\"addedExtra\":7", editedStartWire, StringComparison.Ordinal)
        Assert.Contains("\"producer\":\"galaxy-transformed\"", editedStartWire, StringComparison.Ordinal)

        // (b) UnknownSessionEvent with non-DTO key order and extra top-level fields re-serializes byte-identically
        // and preserves all other top-level fields + key order when a JsonNode transform edits data.
        let customOrderUnknown =
            "{\"id\":\"$EventId\",\"\\ud800\": \"keep-me\", \"data\":{\"x\":1,\"y\":\"a\"},\"timestamp\":\"$Timestamp\",\"parentId\":null,\"type\":\"future.custom_order\",\"trailingMeta\":true}"
        let unknown = Assert.IsType[UnknownSessionEvent](JsonSerializer.Deserialize(customOrderUnknown, context.SessionEvent))
        Assert.Equal("future.custom_order", unknown.Type)
        Assert.Equal(customOrderUnknown, JsonSerializer.Serialize[SessionEvent](unknown, context.SessionEvent))
        for key in []string{"__galaxyOriginatingMessageId", "__galaxy\\ud800", "\\u005f_galaxy\\udc00"} {
            let annotated = customOrderUnknown.Replace("\"data\":", "\"$key\":\"private\",\"data\":")
            let privateRecord = Assert.IsType[UnknownSessionEvent](JsonSerializer.Deserialize(annotated, context.SessionEvent))
            Assert.Equal(annotated, privateRecord.RawElement.GetRawText())
            Assert.Equal(customOrderUnknown.Replace(", \"data\":", ",\"data\":"), JsonSerializer.Serialize[SessionEvent](privateRecord, context.SessionEvent))
        }

        let editedUnknown = Assert.IsType[UnknownSessionEvent](unknown.TransformDataObject(obj -> {
            obj["x"] = 2
            obj["z"] = true
        }))
        let expectedEditedUnknown =
            "{\"id\":\"$EventId\",\"\\ud800\": \"keep-me\",\"data\":{\"x\":2,\"y\":\"a\",\"z\":true},\"timestamp\":\"$Timestamp\",\"parentId\":null,\"type\":\"future.custom_order\",\"trailingMeta\":true}"
        Assert.Equal(expectedEditedUnknown, JsonSerializer.Serialize[SessionEvent](editedUnknown, context.SessionEvent))
    }

    @Fact
    public func KnownEventWithLoneSurrogateDecodesWithReplacementAndPreservesRawBytes() {
        let context = SessionEventsJsonContext.Default
        let wire = EnvelopeJson("session.error", "{\"errorType\":\"query\",\"message\":\"\\ud800\"}", nil)

        using let doc = JsonDocument.Parse(wire)
        Assert.True(SessionEventRecordValidator.ValidatePayload("session.error", doc.RootElement.GetProperty("data")).IsValid)

        let parsed = Assert.IsType[SessionErrorEvent](JsonSerializer.Deserialize(wire, context.SessionEvent))
        Assert.Equal("\uFFFD", parsed.Data.Message)
        Assert.Equal(wire, JsonSerializer.Serialize[SessionEvent](parsed, context.SessionEvent))

        let edited = Assert.IsType[SessionErrorEvent](parsed.TransformDataObject(obj -> {
            obj["errorCode"] = "cleaned"
        }))
        Assert.Equal("\uFFFD", edited.Data.Message)
        Assert.Equal("cleaned", edited.Data.ErrorCode)
    }

    @Fact
    public func NodeTransformPreservesOpaqueAndEscapedMemberSlicesAroundNestedEdits() {
        let data = "{\"future\\u0058\":\"\\u0041\",\"\\ud800\":1,\"\\ud801\":2,\"nested\":[{\"\\ud802\":3,\"value\":\"\\u0042\",\"edit\":0,\"remove\":true}]}"
        let event = JsonSerializer.Deserialize(EnvelopeJson("future.event", data, nil), SessionEventsJsonContext.Default.SessionEvent)!!
        let edited = event.TransformDataObject(obj -> {
            let items = obj["nested"]!!.AsArray()
            items[0]!!["edit"] = 1
            let _ = items[0]!!.AsObject().Remove("remove")
            items.Insert(0, nil)
        })
        let expected = "{\"future\\u0058\":\"\\u0041\",\"\\ud800\":1,\"\\ud801\":2,\"nested\":[null,{\"\\ud802\":3,\"value\":\"\\u0042\",\"edit\":1}]}"
        Assert.Equal(expected, edited.RawData.GetRawText())
    }

    @Fact
    public func NodeTransformMovesOpaqueMembersWhenSwappingVisiblyEqualObjects() {
        let data = "{\"items\":[{\"\\ud800\":1,\"visible\":true},{\"\\ud801\":2,\"visible\":true}]}"
        let event = JsonSerializer.Deserialize(EnvelopeJson("future.event", data, nil), SessionEventsJsonContext.Default.SessionEvent)!!
        let edited = event.TransformDataObject(obj -> {
            let items = obj["items"]!!.AsArray()
            let first = items[0]
            items.RemoveAt(0)
            items.Add(first)
        })
        let expected = "{\"items\":[{\"\\ud801\":2,\"visible\":true},{\"\\ud800\":1,\"visible\":true}]}"
        Assert.Equal(expected, edited.RawData.GetRawText())
    }

    @Fact
    public func NodeTransformDoesNotCopyOpaqueMembersFromAReplacedObject() {
        let data = "{\"item\":{\"\\ud800\":1,\"internal\":false}}"
        let event = JsonSerializer.Deserialize(EnvelopeJson("future.event", data, nil), SessionEventsJsonContext.Default.SessionEvent)!!
        let edited = event.TransformDataObject(obj -> {
            let replacement = JsonObject()
            replacement["visible"] = true
            obj["item"] = replacement
        })
        Assert.Equal("{\"item\":{\"visible\":true}}", edited.RawData.GetRawText())
    }

    @Theory
    @InlineData("not-a-date")
    @InlineData("2026-02-29T12:00:00Z")
    @InlineData("2026-12-17T12:00:00")
    @InlineData("9000-01-16T04:15:60Z")
    public func ResumeBuilderRejectsInvalidPayloadDateTime(value string) {
        let error = Assert.Throws[InvalidOperationException](() -> SessionResumeEventBuilder(value, 1).BuildData())
        Assert.Contains("resumeTime", error.Message, StringComparison.Ordinal)
    }

    @Theory
    @InlineData("{\"eventCount\":1,\"resumeTime\":\"\\ud800\"}", "resumeTime")
    @InlineData("{\"eventCount\":1,\"resumeTime\":\"2026-12-17T12:00:00Z\",\"verbosity\":\"\\ud800\"}", "verbosity")
    @InlineData("{\"eventCount\":1,\"resumeTime\":\"2026-12-17T12:00:00Z\",\"contextTier\":\"\\ud800\"}", "contextTier")
    public func UndecodableStringsFailConstrainedPayloadFieldsWithoutThrowing(json string, member string) {
        let payload = JsonElement.Parse(json)
        let result = SessionEventRecordValidator.ValidatePublicPayload("session.resume", payload)
        Assert.Equal(SessionEventPayloadStatus.Invalid, result.Status)
        Assert.Contains("data." + member, result.Reason!!, StringComparison.Ordinal)
    }

    @Theory
    @InlineData("6000-12-31T23:59:60Z")
    @InlineData("9999-12-31T23:59:60Z")
    @InlineData("6000-12-31T22:59:60-01:00")
    public func ResumeBuilderAcceptsLateYearMonthEndLeapSeconds(value string) {
        Assert.Equal(value, SessionResumeEventBuilder(value, 1).BuildData().ResumeTime)
    }

    @Fact
    public func NestedRequiredFieldsFailWhenOmittedAndSucceedWhenExplicitlyZero() {
        let emptyMetrics = Dictionary[string, ModelMetric]()

        // Omitting numeric required fields on SessionShutdownCodeChanges (only FilesModified set) MUST fail!
        let partialChanges = SessionShutdownCodeChanges{FilesModified: List[string]{"a.gs"}}
        AssertMissing(
            () -> SessionShutdownEventBuilder("routine", 10, 1000, partialChanges, emptyMetrics).BuildData(),
            "linesAdded"
        )
        AssertMissing(
            () -> SessionShutdownCodeChangesBuilder().WithFilesModified(List[string]{"a.gs"}).Build(),
            "linesAdded"
        )
        AssertMissing(
            () -> SessionShutdownCodeChangesBuilder().WithLinesAdded(0).WithFilesModified(List[string]{"a.gs"}).Build(),
            "linesRemoved"
        )

        // Explicitly supplying 0 for LinesAdded and LinesRemoved succeeds (both DTO initializer and nested builder).
        let explicitZeroDto = SessionShutdownCodeChanges{LinesAdded: 0, LinesRemoved: 0, FilesModified: List[string]()}
        let builtFromDto = SessionShutdownEventBuilder("routine", 0, 0, explicitZeroDto, emptyMetrics).BuildData()
        Assert.Equal(0L, builtFromDto.CodeChanges!!.LinesAdded)
        Assert.Equal(0L, builtFromDto.CodeChanges!!.LinesRemoved)

        let builtFromNestedBuilder = SessionShutdownEventBuilder()
            .WithShutdownType("routine")
            .WithTotalApiDurationMs(0)
            .WithSessionStartTime(0)
            .WithCodeChanges(SessionShutdownCodeChangesBuilder().WithLinesAdded(0).WithLinesRemoved(0).WithFilesModified(List[string]()))
            .WithModelMetrics(Dictionary[string, ModelMetric]{
                ["gpt-5.4"] = ModelMetricBuilder()
                    .WithRequests(ModelMetricRequestsBuilder().WithCount(0))
                    .WithUsage(ModelMetricUsageBuilder().WithInput(0).WithOutput(0).WithCacheRead(0).WithCacheWrite(0))
                    .Build()
            })
            .BuildData()
        Assert.Equal(0L, builtFromNestedBuilder.ModelMetrics!!["gpt-5.4"].Requests!!.Count)
        Assert.Equal(0L, builtFromNestedBuilder.ModelMetrics!!["gpt-5.4"].Usage!!.Input)

        // Omitting nested required fields inside ModelMetrics dictionary entries MUST fail!
        let badMetricMap = Dictionary[string, ModelMetric]{
            ["gpt-5.4"] = ModelMetric{
                Requests: ModelMetricRequests{Count: 1},
                Usage: ModelMetricUsage{Input: 10, Output: 5, CacheRead: 0}
            }
        }
        AssertMissing(
            () -> SessionShutdownEventBuilder("routine", 1, 1, explicitZeroDto, badMetricMap).BuildData(),
            "cacheWrite"
        )

        // Omitting required nested string fields (WorkingDirectoryContext.cwd, ResponsesReasoning.effort) MUST fail!
        AssertMissing(
            () -> SessionStartEventBuilder(SessionId, 1, "galaxy", "0.1.0", Timestamp)
                .WithContext(WorkingDirectoryContext{Branch: "main"})
                .BuildData(),
            "cwd"
        )
        AssertMissing(
            () -> SessionInfoEventBuilder(SessionInfoType(SessionInfoType.Model), "msg")
                .WithResponsesReasoning(ResponsesReasoning{Model: "m", InitialEffort: "low"})
                .BuildData(),
            "effort"
        )
    }

    @Fact
    public async func GeneratedValidatorsAndBuildersEnforceAuthoredSchemaConstraints() Task {
        let repoRoot = RepoPaths.FindRepoRoot()
        let workRoot = Path.Combine(repoRoot, "artifacts", "oneof-validator-test-${Guid.NewGuid():N}")
        let schemaDir = Path.Combine(workRoot, "schema")
        let probeDir = Path.Combine(workRoot, "probe")
        let host = RepoPaths.ResolveDotnetPath()

        try {
            let _ = Directory.CreateDirectory(schemaDir)
            let _ = Directory.CreateDirectory(probeDir)
            for name in []string{"protocol-version.json", "lifecycle-diagnostics.schema.json"} {
                File.Copy(Path.Combine(repoRoot, "schema", name), Path.Combine(schemaDir, name))
            }
            File.WriteAllText(Path.Combine(schemaDir, "api.schema.json"), SchemaFixture.MinimalApi)
            let envelope = "\"allOf\":[{\"$$ref\":\"#/definitions/SessionEventEnvelope\"}]"
            let eventSchema =
                "{\n" +
                "  \"$$schema\": \"https://json-schema.org/draft/2019-09/schema\",\n" +
                "  \"definitions\": {\n" +
                "    \"SessionEventEnvelope\": {\n" +
                "      \"type\": \"object\",\n" +
                "      \"additionalProperties\": true,\n" +
                "      \"required\": [\"type\", \"data\", \"id\", \"timestamp\", \"parentId\"],\n" +
                "      \"properties\": {\n" +
                "        \"type\": { \"type\": \"string\" },\n" +
                "        \"data\": {\"x-raw-json\":true},\n" +
                "        \"id\": { \"type\": \"string\" },\n" +
                "        \"timestamp\": { \"type\": \"string\" },\n" +
                "        \"parentId\": { \"type\": [\"string\", \"null\"] }\n" +
                "      }\n" +
                "    },\n" +
                "    \"IntValue\": { \"type\": \"integer\" },\n" +
                "    \"ContextTier\": {\"x-raw-json\":true,\"enum\":[null,\"default\",\"long_context\"]},\n" +
                "    \"ResumeRecord\":{\"type\":\"object\",\"stability\":\"stable\",$envelope,\"properties\":{\n" +
                "      \"type\":{\"const\":\"session.resume\"},\"data\":{\"type\":\"object\",\"properties\":{\"contextTier\":{\"$$ref\":\"#/definitions/ContextTier\"}}}\n" +
                "    }},\n" +
                "    \"UnionCheckData\": {\n" +
                "      \"type\": \"object\",\n" +
                "      \"properties\": {\n" +
                "        \"opaque\": { \"x-raw-json\":true, \"properties\":{\"nested\":{\"anyOf\":[{\"type\":\"string\"}]}} }\n" +
                "      }\n" +
                "    },\n" +
                "    \"UnionCheckRecord\": {\n" +
                "      \"type\": \"object\",\n" +
                "      \"stability\": \"experimental\",\n" +
                "      $envelope,\n" +
                "      \"properties\": {\n" +
                "        \"type\": { \"type\": \"string\", \"const\": \"test.union_check\" },\n" +
                "        \"data\": { \"$$ref\": \"#/definitions/UnionCheckData\" }\n" +
                "      }\n" +
                "    },\n" +
                "    \"Child\": { \"type\":\"object\", \"required\":[\"amount\"], \"properties\":{\"amount\":{\"type\":\"integer\"}} },\n" +
                "    \"SharedLabel\":{\"type\":\"object\",\"properties\":{\"label\":{\"type\":\"string\"}}},\n" +
                "    \"RequiredLabel\":{\"type\":\"object\",\"allOf\":[{\"$$ref\":\"#/definitions/SharedLabel\"}],\"required\":[\"label\"],\"properties\":{}},\n" +
                "    \"Category\":{\"type\":\"string\",\"x-extensible-enum\":[\"known\"]},\n" +
                "    \"BuilderCheckData\": {\"type\":\"object\",\"required\":[\"count\",\"child\"],\"properties\":{\n" +
                "      \"count\":{\"type\":[\"integer\",\"null\"],\"minimum\":1,\"maximum\":1},\n" +
                "      \"child\":{\"anyOf\":[{\"$$ref\":\"#/definitions/Child\"},{\"type\":\"null\"}]},\n" +
                "      \"category\":{\"anyOf\":[{\"$$ref\":\"#/definitions/Category\"},{\"type\":\"null\"}]},\n" +
                "      \"groups\":{\"type\":\"array\",\"items\":{\"type\":\"object\",\"additionalProperties\":{\"type\":\"array\",\"items\":{\"$$ref\":\"#/definitions/Child\"}}}},\n" +
                "      \"label\":{\"type\":\"string\",\"minLength\":2,\"maxLength\":2},\n" +
                "      \"costUsd\":{\"type\":\"number\"},\n" +
                "      \"nullableCost\":{\"type\":[\"number\",\"null\"],\"x-type\":\"decimal\"},\n" +
                "      \"signedRef\":{\"$$ref\":\"#/definitions/IntValue\"},\n" +
                "      \"unsignedRef\":{\"$$ref\":\"#/definitions/IntValue\",\"x-type\":\"uint64\"},\n" +
                "      \"unsignedNumber\":{\"type\":\"number\",\"x-type\":\"uint64\"},\n" +
                "      \"signedNumber\":{\"type\":\"number\",\"x-type\":\"int64\"},\n" +
                "      \"optionalLabel\":{\"$$ref\":\"#/definitions/SharedLabel\"},\n" +
                "      \"requiredLabel\":{\"$$ref\":\"#/definitions/RequiredLabel\"}\n" +
                "    }},\n" +
                "    \"BuilderCheckRecord\":{\"type\":\"object\",\"stability\":\"experimental\",$envelope,\"properties\":{\n" +
                "      \"type\":{\"type\":\"string\",\"const\":\"test.builder_check\"},\"data\":{\"$$ref\":\"#/definitions/BuilderCheckData\"}\n" +
                "    }},\n" +
                "    \"RootMap\":{\"type\":\"object\",\"additionalProperties\":{\"$$ref\":\"#/definitions/Child\"}},\n" +
                "    \"RootMapRecord\":{\"type\":\"object\",\"stability\":\"experimental\",$envelope,\"properties\":{\n" +
                "      \"type\":{\"type\":\"string\",\"const\":\"test.root_map\"},\"data\":{\"$$ref\":\"#/definitions/RootMap\"}\n" +
                "    }},\n" +
                "    \"UnsignedRoot\":{\"type\":\"number\",\"x-type\":\"uint64\"},\n" +
                "    \"UnsignedRootRecord\":{\"type\":\"object\",\"stability\":\"experimental\",$envelope,\"properties\":{\n" +
                "      \"type\":{\"type\":\"string\",\"const\":\"test.unsigned_root\"},\"data\":{\"$$ref\":\"#/definitions/UnsignedRoot\"}\n" +
                "    }},\n" +
                "    \"KeywordRecord\":{\"type\":\"object\",\"stability\":\"experimental\",$envelope,\"properties\":{\n" +
                "      \"type\":{\"type\":\"string\",\"const\":\"test.keyword\"},\"data\":{\"type\":\"object\",\"required\":[\"range\",\"unmanaged\",\"data\",\"dataValue\"],\"properties\":{\n" +
                "        \"range\":{\"type\":\"string\"},\"unmanaged\":{\"type\":\"string\"},\"data\":{\"type\":\"string\"},\"dataValue\":{\"type\":\"string\"}\n" +
                "      }}\n" +
                "    }},\n" +
                "    \"RecursiveList\":{\"type\":\"array\",\"items\":{\"type\":\"object\",\"required\":[\"amount\"],\"properties\":{\n" +
                "      \"amount\":{\"type\":\"integer\"},\"children\":{\"$$ref\":\"#/definitions/RecursiveList\"}\n" +
                "    }}},\n" +
                "    \"RecursiveMap\":{\"type\":\"object\",\"additionalProperties\":{\"type\":\"object\",\"required\":[\"amount\"],\"properties\":{\n" +
                "      \"amount\":{\"type\":\"integer\"},\"children\":{\"$$ref\":\"#/definitions/RecursiveMap\"}\n" +
                "    }}},\n" +
                "    \"RecursiveListRecord\":{\"type\":\"object\",\"stability\":\"experimental\",$envelope,\"properties\":{\n" +
                "      \"type\":{\"type\":\"string\",\"const\":\"test.recursive_list\"},\"data\":{\"$$ref\":\"#/definitions/RecursiveList\"}\n" +
                "    }},\n" +
                "    \"RecursiveMapRecord\":{\"type\":\"object\",\"stability\":\"experimental\",$envelope,\"properties\":{\n" +
                "      \"type\":{\"type\":\"string\",\"const\":\"test.recursive_map\"},\"data\":{\"$$ref\":\"#/definitions/RecursiveMap\"}\n" +
                "    }},\n" +
                "    \"SessionEvent\": { \"type\": \"object\", \"oneOf\": [{ \"$$ref\": \"#/definitions/ResumeRecord\" }, { \"$$ref\": \"#/definitions/UnionCheckRecord\" }, { \"$$ref\": \"#/definitions/BuilderCheckRecord\" }, { \"$$ref\": \"#/definitions/RootMapRecord\" }, { \"$$ref\": \"#/definitions/UnsignedRootRecord\" }, { \"$$ref\": \"#/definitions/KeywordRecord\" }, { \"$$ref\": \"#/definitions/RecursiveListRecord\" }, { \"$$ref\": \"#/definitions/RecursiveMapRecord\" }] }\n" +
                "  }\n" +
                "}\n"
            File.WriteAllText(Path.Combine(schemaDir, "session-events.schema.json"), eventSchema)
            Assert.Empty(ContractGenerator.Generate(schemaDir, Path.Combine(probeDir, "Generated")))

            let gsproj =
                "<Project>\n" +
                "  <PropertyGroup>\n" +
                "    <GalaxyEnforceProductAnalyzers>true</GalaxyEnforceProductAnalyzers>\n" +
                "  </PropertyGroup>\n" +
                "  <Import Project=\"Sdk.props\" Sdk=\"Gsharp.NET.Sdk\" />\n" +
                "  <PropertyGroup>\n" +
                "    <OutputType>Exe</OutputType>\n" +
                "    <JsonSerializerIsReflectionEnabledByDefault>false</JsonSerializerIsReflectionEnabledByDefault>\n" +
                "  </PropertyGroup>\n" +
                "  <Import Project=\"Sdk.targets\" Sdk=\"Gsharp.NET.Sdk\" />\n" +
                "</Project>\n"
            File.WriteAllText(Path.Combine(probeDir, "UnionProbe.gsproj"), gsproj)

            let program =
                "package UnionProbe\n\n" +
                "import Galaxy.Contracts\n" +
                "import System\n" +
                "import System.Collections.Generic\n" +
                "import System.Text.Json\n\n" +
                "func Check(ok bool, msg string) { if !ok { throw InvalidOperationException(msg) } }\n\n" +
                "func CheckRejected(build Func[JsonElement], expected string) {\n" +
                "    try {\n" +
                "        let _ = build()\n" +
                "        throw Exception(\"accepted invalid assignment: \" + expected)\n" +
                "    } catch (e InvalidOperationException) {\n" +
                "        Check(e.Message.Contains(expected, StringComparison.Ordinal), e.Message)\n" +
                "    }\n" +
                "}\n\n" +
                "func Main() {\n" +
                "    let keywords = TestKeywordEventBuilder(\"range\", \"unmanaged\", \"data\", \"dataValue\").BuildData()\n" +
                "    Check(keywords.Range == \"range\" && keywords.Unmanaged == \"unmanaged\", \"keyword constructor parameters\")\n" +
                "    Check(keywords.Data == \"data\" && keywords.DataValue == \"dataValue\", \"distinct logical constructor parameters\")\n" +
                "    let extensions = Dictionary[string, JsonElement]{[\"__galaxy\" + char(0xD800).ToString()] = JsonElement.Parse(\"1\"), [\"galaxyArchive\"] = JsonElement.Parse(\"2\"), [\"keep\"] = JsonElement.Parse(\"3\")}\n" +
                "    let keywordEvent = TestKeywordEventBuilder(\"range\", \"unmanaged\", \"data\", \"dataValue\").Build(SessionEventEnvelope{Type: \"test.keyword\", AdditionalProperties: extensions})\n" +
                "    let publicWire = JsonSerializer.SerializeToElement[SessionEvent](keywordEvent, SessionEventsJsonContext.Default.SessionEvent)\n" +
                "    Check(!publicWire.GetRawText().Contains(\"__galaxy\", StringComparison.Ordinal) && !publicWire.TryGetProperty(\"galaxyArchive\", out _) && publicWire.GetProperty(\"keep\").GetInt32() == 3 && extensions.Count == 3, \"typed serialization filters private names without mutating extensions\")\n" +
                "    Check(SessionEventRecordValidator.ValidatePayload(\"test.union_check\", JsonElement.Parse(\"{\\\"opaque\\\":{\\\"nested\\\":42}}\")).IsValid, \"opaque subtrees are not validated\")\n" +
                "    Check(SessionEventRecordValidator.ValidatePayload(\"session.resume\", JsonElement.Parse(\"{\\\"contextTier\\\":\\\"long_context\\\"}\")).IsValid, \"referenced tier accepts known values\")\n" +
                "    let invalidTier = SessionEventRecordValidator.ValidatePayload(\"session.resume\", JsonElement.Parse(\"{\\\"contextTier\\\":42}\"))\n" +
                "    Check(!invalidTier.IsValid && invalidTier.Reason!!.Contains(\"data.contextTier\", StringComparison.Ordinal), \"referenced tier rejects invalid values\")\n" +
                "    let raw = TestBuilderCheckEventBuilder(nil, nil).WithCategory(\"known\").BuildRawData()\n" +
                "    Check(raw.GetProperty(\"count\").ValueKind == JsonValueKind.Null && raw.GetProperty(\"child\").ValueKind == JsonValueKind.Null, \"required explicit nulls\")\n" +
                "    Check(raw.GetProperty(\"category\").GetString() == \"known\", \"wrapped enum value\")\n" +
                "    let nullable = TestBuilderCheckEventBuilder(nil, nil).WithCategory(cast[string?](nil)).BuildRawData()\n" +
                "    Check(nullable.GetProperty(\"category\").ValueKind == JsonValueKind.Null, \"wrapped enum explicit null\")\n" +
                "    Check(!TestBuilderCheckEventBuilder(nil, nil).BuildRawData().TryGetProperty(\"category\", out _), \"wrapped enum omission\")\n" +
                "    let groups = List[Dictionary[string, List[Child]]]{Dictionary[string, List[Child]]{[\"g\"] = List[Child]{Child()}}}\n" +
                "    try {\n" +
                "        let _ = TestBuilderCheckEventBuilder(nil, nil).WithGroups(groups).BuildRawData()\n" +
                "        throw Exception(\"accepted omitted nested required amount\")\n" +
                "    } catch (e InvalidOperationException) {\n" +
                "        Check(e.Message.Contains(\"data.groups[0].g[0].amount\", StringComparison.Ordinal), \"nested collection error path\")\n" +
                "    }\n" +
                "    groups[0][\"g\"][0].Amount = 0\n" +
                "    let _ = TestBuilderCheckEventBuilder(nil, nil).WithGroups(groups).BuildRawData()\n" +
                "    let tag = \"test.builder_check\"\n" +
                "    Check(SessionEventRecordValidator.ValidatePayload(tag, JsonElement.Parse(\"{\\\"count\\\":1.0,\\\"child\\\":null}\")).IsValid, \"required nullable fixed integer accepts the matching number\")\n" +
                "    Check(!SessionEventRecordValidator.ValidatePayload(tag, JsonElement.Parse(\"{\\\"count\\\":2,\\\"child\\\":null}\")).IsValid, \"required nullable fixed integer rejects other numbers\")\n" +
                "    let builderPrefix = \"{\\\"count\\\":null,\\\"child\\\":null,\"\n" +
                "    Check(SessionEventRecordValidator.ValidatePayload(tag, JsonElement.Parse(builderPrefix + \"\\\"optionalLabel\\\":{\\\"label\\\":null},\\\"requiredLabel\\\":{\\\"label\\\":\\\"ok\\\"}}\")).IsValid, \"optional null in the same ref remains allowed\")\n" +
                "    let nullLabel = SessionEventRecordValidator.ValidatePayload(tag, JsonElement.Parse(builderPrefix + \"\\\"requiredLabel\\\":{\\\"label\\\":null}}\"))\n" +
                "    Check(!nullLabel.IsValid && nullLabel.Reason!!.Contains(\"data.requiredLabel.label\", StringComparison.Ordinal), \"sibling required validates null against the ref\")\n" +
                "    Check(SessionEventRecordValidator.ValidatePayload(tag, JsonElement.Parse(\"{\\\"count\\\":null,\\\"child\\\":null,\\\"label\\\":\\\"😀x\\\"}\")).IsValid, \"supplementary character counts once\")\n" +
                "    Check(!SessionEventRecordValidator.ValidatePayload(tag, JsonElement.Parse(\"{\\\"count\\\":null,\\\"child\\\":null,\\\"label\\\":\\\"😀\\\"}\")).IsValid, \"minLength counts code points\")\n" +
                "    Check(!SessionEventRecordValidator.ValidatePayload(tag, JsonElement.Parse(\"{\\\"count\\\":null,\\\"child\\\":null,\\\"label\\\":\\\"😀xy\\\"}\")).IsValid, \"maxLength counts code points\")\n" +
                "    Check(!SessionEventRecordValidator.ValidatePayload(tag, JsonElement.Parse(\"{\\\"count\\\":null,\\\"child\\\":null,\\\"label\\\":\\\"\\\\ud800x\\\"}\")).IsValid, \"string length rejects undecodable strings\")\n" +
                "    Check(!SessionEventRecordValidator.ValidatePayload(tag, JsonElement.Parse(\"{\\\"count\\\":null,\\\"child\\\":null,\\\"costUsd\\\":1e100}\")).IsValid, \"inferred decimal rejects overflow\")\n" +
                "    Check(!SessionEventRecordValidator.ValidatePayload(tag, JsonElement.Parse(\"{\\\"count\\\":null,\\\"child\\\":null,\\\"nullableCost\\\":1e100}\")).IsValid, \"queued nullable decimal rejects overflow\")\n" +
                "    let maximum = \"18446744073709551615.0\"\n" +
                "    let prefix = \"{\\\"count\\\":null,\\\"child\\\":null,\"\n" +
                "    let counters = JsonElement.Parse(prefix + \"\\\"signedRef\\\":-1,\\\"unsignedRef\\\":\" + maximum + \",\\\"unsignedNumber\\\":\" + maximum + \"}\")\n" +
                "    Check(SessionEventRecordValidator.ValidatePayload(tag, counters).IsValid, \"different integer representations of one schema\")\n" +
                "    let typed = cast[TestBuilderCheckEvent](SessionEvent.FromEnvelope(SessionEventEnvelope{Type: tag, Data: counters}))\n" +
                "    Check(typed.Data.UnsignedRef == uint64.MaxValue && typed.Data.UnsignedNumber == uint64.MaxValue, \"bind unsigned maximum\")\n" +
                "    Check(!SessionEventRecordValidator.ValidatePayload(tag, JsonElement.Parse(prefix + \"\\\"signedRef\\\":\" + maximum + \"}\")).IsValid, \"signed ref rejects unsigned maximum\")\n" +
                "    for pair in []string{\"\\\"unsignedNumber\\\":-1\", \"\\\"unsignedNumber\\\":1.5\", \"\\\"signedNumber\\\":-1.5\"} {\n" +
                "        Check(!SessionEventRecordValidator.ValidatePayload(tag, JsonElement.Parse(prefix + pair + \"}\")).IsValid, \"invalid integer override \" + pair)\n" +
                "    }\n" +
                "    let unsigned = JsonElement.Parse(maximum)\n" +
                "    Check(SessionEventRecordValidator.ValidatePayload(\"test.unsigned_root\", unsigned).IsValid, \"root override\")\n" +
                "    let root = cast[TestUnsignedRootEvent](SessionEvent.FromEnvelope(SessionEventEnvelope{Type: \"test.unsigned_root\", Data: unsigned}))\n" +
                "    Check(root.Data.Value == uint64.MaxValue, \"root converter accepts integral decimal\")\n" +
                "    let entries = Dictionary[string, Child]{[\"g\"] = Child()}\n" +
                "    try {\n" +
                "        let _ = TestRootMapEventBuilder().WithValue(entries).BuildRawData()\n" +
                "        throw Exception(\"accepted omitted required map value field\")\n" +
                "    } catch (e InvalidOperationException) {\n" +
                "        Check(e.Message.Contains(\"data.g.amount\", StringComparison.Ordinal), \"root map error path\")\n" +
                "    }\n" +
                "    entries[\"g\"].Amount = 0\n" +
                "    Check(TestRootMapEventBuilder().WithValue(entries).BuildRawData().GetProperty(\"g\").GetProperty(\"amount\").GetInt64() == 0, \"explicit zero in root map\")\n" +
                "    let listLeaf = RecursiveListItem()\n" +
                "    let list = List[RecursiveListItem]{RecursiveListItem{Amount: 1, Children: RecursiveList(List[RecursiveListItem]{listLeaf})}}\n" +
                "    let listBuilder = TestRecursiveListEventBuilder().WithValue(list)\n" +
                "    CheckRejected(() -> listBuilder.BuildRawData(), \"data[0].children[0].amount\")\n" +
                "    listLeaf.Amount = 0\n" +
                "    Check(listBuilder.BuildRawData()[0].GetProperty(\"children\")[0].GetProperty(\"amount\").GetInt64() == 0, \"explicit zero in recursive list\")\n" +
                "    listLeaf.Children = RecursiveList(list)\n" +
                "    CheckRejected(() -> listBuilder.BuildRawData(), \"Cyclic payload at 'data[0].children[0].children[0]'\")\n" +
                "    let mapLeaf = RecursiveMapItem()\n" +
                "    let mapItems = Dictionary[string, RecursiveMapItem]{[\"parent\"] = RecursiveMapItem{Amount: 1, Children: RecursiveMap(Dictionary[string, RecursiveMapItem]{[\"leaf\"] = mapLeaf})}}\n" +
                "    let mapBuilder = TestRecursiveMapEventBuilder().WithValue(mapItems)\n" +
                "    CheckRejected(() -> mapBuilder.BuildRawData(), \"data.parent.children.leaf.amount\")\n" +
                "    mapLeaf.Amount = 0\n" +
                "    Check(mapBuilder.BuildRawData().GetProperty(\"parent\").GetProperty(\"children\").GetProperty(\"leaf\").GetProperty(\"amount\").GetInt64() == 0, \"explicit zero in recursive map\")\n" +
                "    Console.WriteLine(\"authored-constraints-ok\")\n" +
                "}\n"
            File.WriteAllText(Path.Combine(probeDir, "Program.gs"), program)

            let outDir = Path.Combine(workRoot, "bin")
            let _ = await RunAsync(host, []string{"build", probeDir, "-c", "Release", "-o", outDir, "-nr:false"})
            let output = await RunAsync(host, []string{Path.Combine(outDir, "UnionProbe.dll")})
            Assert.Contains("authored-constraints-ok", output, StringComparison.Ordinal)
        } finally {
            if Directory.Exists(workRoot) {
                Directory.Delete(workRoot, true)
            }
        }
    }

    @Fact
    public func WriterBuildersFailWhenAnyRequiredFieldIsOmitted() {
        // session.start: 5 required fields
        AssertMissing(() -> SessionStartEventBuilder().WithVersion(1).WithProducer("galaxy").WithGalaxyVersion("0.1.0").WithStartTime(Timestamp).BuildData(), "sessionId")
        AssertMissing(() -> SessionStartEventBuilder().WithSessionId(SessionId).WithProducer("galaxy").WithGalaxyVersion("0.1.0").WithStartTime(Timestamp).BuildData(), "version")
        AssertMissing(() -> SessionStartEventBuilder().WithSessionId(SessionId).WithVersion(1).WithGalaxyVersion("0.1.0").WithStartTime(Timestamp).BuildData(), "producer")
        AssertMissing(() -> SessionStartEventBuilder().WithSessionId(SessionId).WithVersion(1).WithProducer("galaxy").WithStartTime(Timestamp).BuildData(), "galaxyVersion")
        AssertMissing(() -> SessionStartEventBuilder().WithSessionId(SessionId).WithVersion(1).WithProducer("galaxy").WithGalaxyVersion("0.1.0").BuildData(), "startTime")

        // session.resume: 2 required fields
        AssertMissing(() -> SessionResumeEventBuilder().WithEventCount(5).BuildData(), "resumeTime")
        AssertMissing(() -> SessionResumeEventBuilder().WithResumeTime(Timestamp).BuildData(), "eventCount")

        // session.shutdown: 5 required fields
        let changes = SessionShutdownCodeChanges{LinesAdded: 1, LinesRemoved: 0, FilesModified: List[string]()}
        let metrics = Dictionary[string, ModelMetric]()
        AssertMissing(() -> SessionShutdownEventBuilder().WithTotalApiDurationMs(1).WithSessionStartTime(1).WithCodeChanges(changes).WithModelMetrics(metrics).BuildData(), "shutdownType")
        AssertMissing(() -> SessionShutdownEventBuilder().WithShutdownType("routine").WithSessionStartTime(1).WithCodeChanges(changes).WithModelMetrics(metrics).BuildData(), "totalApiDurationMs")
        AssertMissing(() -> SessionShutdownEventBuilder().WithShutdownType("routine").WithTotalApiDurationMs(1).WithCodeChanges(changes).WithModelMetrics(metrics).BuildData(), "sessionStartTime")
        AssertMissing(() -> SessionShutdownEventBuilder().WithShutdownType("routine").WithTotalApiDurationMs(1).WithSessionStartTime(1).WithModelMetrics(metrics).BuildData(), "codeChanges")
        AssertMissing(() -> SessionShutdownEventBuilder().WithShutdownType("routine").WithTotalApiDurationMs(1).WithSessionStartTime(1).WithCodeChanges(changes).BuildData(), "modelMetrics")

        // Invalid nested required field fails to build
        let badChanges = SessionShutdownCodeChanges()
        let _ = Assert.Throws[InvalidOperationException](() -> SessionShutdownEventBuilder("routine", 1, 1, badChanges, metrics).BuildData())

        // session.holder_registered: 2 required fields
        AssertMissing(() -> SessionHolderRegisteredEventBuilder().WithShared(false).BuildData(), "runtimeInstanceId")
        AssertMissing(() -> SessionHolderRegisteredEventBuilder().WithRuntimeInstanceId("rt-1").BuildData(), "shared")

        // session.error / session.warning / session.info: 2 required fields each
        AssertMissing(() -> SessionErrorEventBuilder().WithMessage("boom").BuildData(), "errorType")
        AssertMissing(() -> SessionErrorEventBuilder().WithErrorType(SessionErrorType.Offline).BuildData(), "message")
        AssertMissing(() -> SessionWarningEventBuilder().WithMessage("warn").BuildData(), "warningType")
        AssertMissing(() -> SessionWarningEventBuilder().WithWarningType(SessionWarningType.IfcBlocked).BuildData(), "message")
        AssertMissing(() -> SessionInfoEventBuilder().WithMessage("info").BuildData(), "infoType")
        AssertMissing(() -> SessionInfoEventBuilder().WithInfoType(SessionInfoType.Cancellation).BuildData(), "message")

        // Pinned ephemeral builders reject envelopes without ephemeral: true
        let durableIdleEnv = SessionEventEnvelope{Type: "session.idle", Id: EventId, Timestamp: Timestamp, ParentId: nil}
        let _ = Assert.Throws[InvalidOperationException](() -> SessionIdleEventBuilder().Build(durableIdleEnv))
        let durableAssistantIdleEnv = SessionEventEnvelope{Type: "assistant.idle", Id: EventId, Timestamp: Timestamp, ParentId: nil}
        let _ = Assert.Throws[InvalidOperationException](() -> AssistantIdleEventBuilder().Build(durableAssistantIdleEnv))
    }

    private func AssertMissing(action Action, field string) {
        let error = Assert.Throws[InvalidOperationException](action)
        Assert.Contains(field, error.Message, StringComparison.Ordinal)
    }

    @Fact
    public func SchemaPinsEphemeralAndStabilityMarkersMatchSpecification() {
        Assert.True(SessionEventPersistence.IsAlwaysEphemeral("session.idle"))
        Assert.True(SessionEventPersistence.IsAlwaysEphemeral("assistant.idle"))
        Assert.True(SessionEventPersistence.IsAlwaysEphemeral("assistant.usage"))
        Assert.True(SessionEventPersistence.IsAlwaysEphemeral("assistant.intent"))
        Assert.False(SessionEventPersistence.IsAlwaysEphemeral("session.run_settled"))
        Assert.False(SessionEventPersistence.IsAlwaysEphemeral("session.holder_registered"))
        Assert.False(SessionEventPersistence.IsAlwaysEphemeral("session.start"))
        Assert.False(SessionEventPersistence.IsAlwaysEphemeral("session.resume"))
        Assert.False(SessionEventPersistence.IsAlwaysEphemeral("session.shutdown"))
        Assert.False(SessionEventPersistence.IsAlwaysEphemeral("session.error"))
        Assert.False(SessionEventPersistence.IsAlwaysEphemeral("session.warning"))
        Assert.False(SessionEventPersistence.IsAlwaysEphemeral("session.info"))

        let schemaPath = Path.Combine(RepoPaths.FindRepoRoot(), "schema", "session-events.schema.json")
        using let doc = JsonDocument.Parse(File.ReadAllText(schemaPath))
        let branches = Dictionary[string, JsonElement](StringComparer.Ordinal)
        let definitions = doc.RootElement.GetProperty("definitions")
        for reference in definitions.GetProperty("SessionEvent").GetProperty("oneOf").EnumerateArray() {
            let branch = definitions.GetProperty(reference.GetProperty("$$ref").GetString()!!.Split('/')[2])
            let tag = branch.GetProperty("properties").GetProperty("type").GetProperty("const").GetString()!!
            branches[tag] = branch
        }
        Assert.Equal(29, branches.Count)
        Assert.Equal("stable", branches["abort"].GetProperty("stability").GetString())
        for tag in []string{"tool.execution_progress", "tool.shell_output", "external_tool.completed", "session.tools_updated", "model.log"} {
            Assert.True(SessionEventPersistence.IsAlwaysEphemeral(tag))
        }
        for tag in []string{"abort", "tool.execution_start", "tool.execution_complete", "external_tool.requested"} {
            Assert.False(SessionEventPersistence.IsAlwaysEphemeral(tag))
        }
        Assert.True(SessionEventPersistence.IsInternal("model.log"))
        Assert.True(SessionEventPersistence.IsAlwaysEphemeral("conversation.repetition.detected"))
        let retry = branches["assistant.turn_retry"]
        Assert.Equal("internal", retry.GetProperty("visibility").GetString())
        Assert.True(SessionEventPersistence.IsAlwaysEphemeral("assistant.turn_retry"))
        Assert.False(SessionEventRecordValidator.IsKnownType("session.binary_removed"))
        Assert.Equal("experimental", branches["model.call_failure"].GetProperty("stability").GetString())
        Assert.True(SessionEventRecordValidator.IsKnownType("model.call_failure"))
        Assert.True(SessionEventPersistence.IsAlwaysEphemeral("model.call_failure"))

        for tag in []string{"session.idle", "assistant.idle", "assistant.usage", "assistant.intent", "pending_messages.modified",
                           "assistant.message_start", "assistant.message_delta", "assistant.reasoning_delta",
                           "assistant.tool_call_delta", "assistant.streaming_delta", "session.tools_updated",
                           "session.background_tasks_changed"} {
            let branch = branches[tag]
            Assert.Equal(if tag is ("assistant.intent" or "pending_messages.modified" or "assistant.tool_call_delta" or
                "assistant.streaming_delta" or "session.tools_updated" or "session.background_tasks_changed") {
                "experimental"
            } else { "stable" },
                branch.GetProperty("stability").GetString())
            Assert.Contains("ephemeral", branch.GetProperty("required").EnumerateArray().Select(e -> e.GetString()!!))
            Assert.Equal(JsonValueKind.True, branch.GetProperty("properties").GetProperty("ephemeral").GetProperty("const").ValueKind)
        }

        let pending = PendingMessagesModifiedEventBuilder()
        Assert.True(pending.IsAlwaysEphemeral)
        let payload = pending.BuildRawData()
        Assert.Equal(0, payload.GetPropertyCount())
        let payloadRef = branches[pending.EventType].GetProperty("properties").GetProperty("data").GetProperty("$$ref").GetString()!!
        let payloadSchema = JsonSchema.FromText(definitions.GetProperty(payloadRef.Split('/')[2]).GetRawText(),
            BuildOptions{SchemaRegistry: SchemaRegistry()})
        Assert.True(payloadSchema.Evaluate(payload).IsValid)
        Assert.False(payloadSchema.Evaluate(JsonElement.Parse("{\"unexpected\":true}")).IsValid)

        let background = SessionBackgroundTasksChangedEventBuilder()
        Assert.True(background.IsAlwaysEphemeral)
        let backgroundPayload = background.BuildRawData()
        Assert.Equal(0, backgroundPayload.GetPropertyCount())
        let backgroundRef = branches[background.EventType].GetProperty("properties").GetProperty("data").GetProperty("$$ref").GetString()!!
        let backgroundSchema = JsonSchema.FromText(definitions.GetProperty(backgroundRef.Split('/')[2]).GetRawText(),
            BuildOptions{SchemaRegistry: SchemaRegistry()})
        Assert.True(backgroundSchema.Evaluate(backgroundPayload).IsValid)
        Assert.False(backgroundSchema.Evaluate(JsonElement.Parse("{\"unexpected\":true}")).IsValid)

        for tag in []string{"session.run_settled", "session.holder_registered"} {
            let branch = branches[tag]
            Assert.Equal("experimental", branch.GetProperty("stability").GetString())
            if branch.TryGetProperty("required", out let required) {
                Assert.DoesNotContain("ephemeral", required.EnumerateArray().Select(e -> e.GetString()!!))
            }
        }

        let errorProps = doc.RootElement.GetProperty("definitions").GetProperty("SessionErrorData").GetProperty("properties")
        for diag in []string{"stack", "statusCode", "providerCallId", "url"} {
            Assert.Equal("experimental", errorProps.GetProperty(diag).GetProperty("x-stability").GetString())
        }
    }

    @Fact
    @Trait("Cost", "NativeParity")
    public async func ProductionLifecycleEventsRoundTripAndValidateUnderNativeAotWithZeroWarnings() Task {
        let repoRoot = RepoPaths.FindRepoRoot()
        let contractsProject = Path.Combine(repoRoot, "src", "Galaxy.Contracts", "Galaxy.Contracts.gsproj")
        let workRoot = Path.Combine(repoRoot, "artifacts", "event-union-aot-${Guid.NewGuid():N}")
        let artifactsPath = Path.Combine(workRoot, "build")
        let probeDir = Path.Combine(workRoot, "probe")
        let host = RepoPaths.ResolveDotnetPath()
        let pairs = AllGoldenPairs()

        try {
            let _ = Directory.CreateDirectory(probeDir)
            let gsproj =
                "<Project>\n" +
                "  <PropertyGroup>\n" +
                "    <GalaxyEnforceProductAnalyzers>true</GalaxyEnforceProductAnalyzers>\n" +
                "  </PropertyGroup>\n" +
                "  <Import Project=\"Sdk.props\" Sdk=\"Gsharp.NET.Sdk\" />\n" +
                "  <PropertyGroup>\n" +
                "    <OutputType>Exe</OutputType>\n" +
                "    <TrimMode>full</TrimMode>\n" +
                "    <JsonSerializerIsReflectionEnabledByDefault>false</JsonSerializerIsReflectionEnabledByDefault>\n" +
                "  </PropertyGroup>\n" +
                "  <ItemGroup>\n" +
                "    <ProjectReference Include=\"$contractsProject\" />\n" +
                "  </ItemGroup>\n" +
                "  <Import Project=\"Sdk.targets\" Sdk=\"Gsharp.NET.Sdk\" />\n" +
                "</Project>\n"
            File.WriteAllText(Path.Combine(probeDir, "Probe.gsproj"), gsproj)

            let lines = List[string]()
            for entry in pairs {
                lines.Add(entry.Item1 + "\t" + entry.Item2)
                lines.Add(entry.Item1 + "\t" + entry.Item3)
            }
            let goldenFile = Path.Combine(workRoot, "goldens.tsv")
            File.WriteAllLines(goldenFile, lines)

            let program =
                "package EventUnionAotProbe\n\n" +
                "import Galaxy.Contracts\n" +
                "import System\n" +
                "import System.IO\n" +
                "import System.Text.Json\n\n" +
                "func Check(ok bool, msg string) { if !ok { throw InvalidOperationException(msg) } }\n\n" +
                "func Main(args []string) {\n" +
                "    Check(!JsonSerializer.IsReflectionEnabledByDefault, \"reflection disabled\")\n" +
                "    let ctx = SessionEventsJsonContext.Default\n" +
                "    for line in File.ReadAllLines(args[0]) {\n" +
                "        let tab = line.IndexOf('\\t')\n" +
                "        let tag = line.Substring(0, tab)\n" +
                "        let wire = line.Substring(tab + 1)\n" +
                "        using let doc = JsonDocument.Parse(wire)\n" +
                "        Check(SessionEventRecordValidator.ValidatePayload(tag, doc.RootElement.GetProperty(\"data\")).IsValid, \"validate \" + tag)\n" +
                "        let ev = JsonSerializer.Deserialize(wire, ctx.SessionEvent)!!\n" +
                "        Check(!(ev is UnknownSessionEvent), \"known \" + tag)\n" +
                "        Check(JsonSerializer.Serialize[SessionEvent](ev, ctx.SessionEvent) == wire, \"roundtrip \" + tag)\n" +
                "    }\n" +
                "    Check(SessionEventRecordValidator.ValidatePayload(\"session.start\", JsonElement.Parse(\"{\\\"sessionId\\\":\\\"s\\\",\\\"version\\\":\\\"1\\\",\\\"producer\\\":\\\"galaxy\\\",\\\"galaxyVersion\\\":\\\"0.1\\\",\\\"startTime\\\":\\\"t\\\"}\")).Status == SessionEventPayloadStatus.Invalid, \"string version\")\n" +
                "    Check(SessionEventRecordValidator.ValidatePayload(\"session.start\", JsonElement.Parse(\"{\\\"sessionId\\\":\\\"s\\\",\\\"version\\\":1,\\\"galaxyVersion\\\":\\\"0.1\\\",\\\"startTime\\\":\\\"t\\\"}\")).Status == SessionEventPayloadStatus.Invalid, \"missing producer\")\n" +
                "    let unknown = JsonSerializer.Deserialize(\"{\\\"type\\\":\\\"future.aot\\\",\\\"data\\\":{\\\"k\\\":1},\\\"id\\\":\\\"$EventId\\\",\\\"timestamp\\\":\\\"$Timestamp\\\",\\\"parentId\\\":null}\", ctx.SessionEvent)!!\n" +
                "    Check(unknown is UnknownSessionEvent, \"unknown aot\")\n" +
                "    let edited = unknown.TransformDataObject(o -> { o[\"k\"] = 2 })\n" +
                "    Check(edited.RawData.GetProperty(\"k\").GetInt32() == 2, \"transform aot\")\n" +
                "    let built = SessionStartEventBuilder().WithSessionId(\"$SessionId\").WithVersion(1).WithProducer(\"galaxy\").WithGalaxyVersion(\"0.1.0\").WithStartTime(\"$Timestamp\").WithContextTier(\"long_context\").BuildData()\n" +
                "    Check(built.Producer == \"galaxy\" && built.ContextTier.GetString() == \"long_context\", \"start builder string tier\")\n" +
                "    let resumed = SessionResumeEventBuilder().WithResumeTime(\"$Timestamp\").WithEventCount(1).WithContextTier(nil).BuildData()\n" +
                "    Check(resumed.ContextTier.ValueKind == JsonValueKind.Null, \"resume builder null tier\")\n" +
                "    Console.WriteLine(\"lifecycle-aot-ok\")\n" +
                "}\n"
            File.WriteAllText(Path.Combine(probeDir, "Program.gs"), program)

            let jitDir = Path.Combine(workRoot, "jit")
            let _ = await RunAsync(host, []string{
                "build", probeDir, "-c", "Release", "--artifacts-path", artifactsPath,
                "-p:UseArtifactsOutput=true", "-o", jitDir, "-nr:false"
            })
            let jitOut = await RunAsync(host, []string{Path.Combine(jitDir, "Probe.dll"), goldenFile})
            Assert.Contains("lifecycle-aot-ok", jitOut, StringComparison.Ordinal)

            let nativeDir = Path.Combine(workRoot, "native")
            let publishOut = await RunAsync(host, []string{
                "publish", probeDir, "-c", "Release", "-r", RepoPaths.GetCurrentPortableRid(),
                "--artifacts-path", artifactsPath, "-p:UseArtifactsOutput=true", "-o", nativeDir,
                "-p:PublishAot=true", "-p:TrimMode=full", "-nr:false"
            })
            Assert.DoesNotMatch("IL[23][0-9]{3}", publishOut)

            let exe = if OperatingSystem.IsWindows() { "Probe.exe" } else { "Probe" }
            let nativeOut = await RunAsync(Path.Combine(nativeDir, exe), []string{goldenFile})
            Assert.Equal(jitOut, nativeOut)
        } finally {
            if Directory.Exists(workRoot) {
                Directory.Delete(workRoot, true)
            }
        }
    }

    private async func RunAsync(executable string, arguments []string) Task[string] {
        let options = ChildProcessOptions(executable)
        options.WorkingDirectory = RepoPaths.FindRepoRoot()
        options.EnvironmentVariables["MSBUILDDISABLENODEREUSE"] = "1"
        options.Arguments.AddRange(arguments)
        options.Timeout = TimeSpan.FromMinutes(5)
        let result = await ChildProcessRunner.RunAsync(options)
        let output = result.StdoutUtf8 + result.StderrUtf8
        Assert.True(!result.TimedOut && result.ExitCode == 0, "$executable ${string.Join(" ", arguments)} failed:\n$output")
        return output
    }
}
