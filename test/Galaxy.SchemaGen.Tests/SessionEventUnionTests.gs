package Galaxy.SchemaGen.Tests

import Galaxy.Contracts
import Galaxy.Testing.Common
import Galaxy.Tools.SchemaGen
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
                    "\"continuePendingWork\":true,\"selectedModel\":\"gpt-5.3-codex\",\"providerId\":\"openai\"," +
                    "\"reasoningEffort\":\"medium\",\"reasoningEffortModel\":\"gpt-5.3-codex\",\"reasoningEffortManaged\":false," +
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
                    "\"modelMetrics\":{\"claude-sonnet-4.6\":{\"requests\":{\"count\":3},\"usage\":{\"inputTokens\":1000,\"outputTokens\":250,\"cacheReadTokens\":500,\"cacheWriteTokens\":100}}}}",
                    nil
                ),
                EnvelopeJson(
                    "session.shutdown",
                    "{\"shutdownType\":\"error\",\"runtimeInstanceId\":\"rt-9\",\"errorReason\":\"fatal crash\"," +
                    "\"totalApiDurationMs\":9223372036854775807,\"sessionStartTime\":1797483967008," +
                    "\"codeChanges\":{\"linesAdded\":100,\"linesRemoved\":25,\"filesModified\":[\"a.gs\",\"b.gs\"]}," +
                    "\"modelMetrics\":{\"claude-sonnet-4.6\":{\"requests\":{\"count\":5,\"cost\":0.125},\"usage\":{\"inputTokens\":5000,\"outputTokens\":1200,\"cacheReadTokens\":2000,\"cacheWriteTokens\":300,\"reasoningTokens\":400}}}," +
                    "\"agentMetrics\":{\"main\":{\"requests\":{\"count\":5,\"cost\":0.125},\"usage\":{\"inputTokens\":5000,\"outputTokens\":1200,\"cacheReadTokens\":2000,\"cacheWriteTokens\":300,\"reasoningTokens\":400}," +
                    "\"modelMetrics\":{\"claude-sonnet-4.6\":{\"requests\":{\"count\":5},\"usage\":{\"inputTokens\":5000,\"outputTokens\":1200,\"cacheReadTokens\":2000,\"cacheWriteTokens\":300}}}}}," +
                    "\"currentModel\":\"claude-sonnet-4.6\",\"currentTokens\":6200,\"systemTokens\":1200,\"conversationTokens\":4000,\"toolDefinitionsTokens\":1000," +
                    "\"eventsFileSizeBytes\":16384," +
                    "\"accountingSnapshot\":{\"totalApiDurationMs\":9999,\"totalUserRequests\":4," +
                    "\"modelMetrics\":{\"claude-sonnet-4.6\":{\"requests\":{\"count\":5},\"usage\":{\"inputTokens\":5000,\"outputTokens\":1200,\"cacheReadTokens\":2000,\"cacheWriteTokens\":300}}}," +
                    "\"agentMetrics\":{\"main\":{\"requests\":{\"count\":5}}}," +
                    "\"codeChanges\":{\"linesAdded\":100,\"linesRemoved\":25,\"filesModified\":[\"a.gs\"]},\"snapshotVersion\":2}," +
                    "\"providerModelMetrics\":{\"anthropic/claude-sonnet-4.6\":{\"requests\":{\"count\":5},\"usage\":{\"inputTokens\":5000,\"outputTokens\":1200,\"cacheReadTokens\":2000,\"cacheWriteTokens\":300}}}," +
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
                "session.info",
                EnvelopeJson("session.info", "{\"infoType\":\"cancellation\",\"message\":\"Cancelled.\"}", nil),
                EnvelopeJson(
                    "session.info",
                    "{\"infoType\":\"model_retry\",\"message\":\"Retrying model call.\",\"url\":\"https://example.invalid/retry\"," +
                    "\"tip\":\"Check connectivity.\",\"responsesReasoning\":{\"model\":\"gpt-5.3-codex\",\"initialEffort\":\"medium\",\"effort\":\"high\"}}",
                    nil
                )
            )
        }
    }

    @Fact
    public func AllTenAuthoredEventsRoundTripMinimalAndFullGoldensByteIdentically() {
        let context = SessionEventsJsonContext.Default
        let pairs = AllGoldenPairs()
        Assert.Equal(10, pairs.Length)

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

        // Invalid closed enum on contextTier -> Invalid; null -> Valid
        let badTier = SessionEventRecordValidator.ValidatePayload(
            "session.start",
            JsonElement.Parse("{\"sessionId\":\"$SessionId\",\"version\":1,\"producer\":\"galaxy\",\"galaxyVersion\":\"0.1.0\",\"startTime\":\"$Timestamp\",\"contextTier\":\"huge\"}")
        )
        Assert.Equal(SessionEventPayloadStatus.Invalid, badTier.Status)
        let nullTier = SessionEventRecordValidator.ValidatePayload(
            "session.start",
            JsonElement.Parse("{\"sessionId\":\"$SessionId\",\"version\":1,\"producer\":\"galaxy\",\"galaxyVersion\":\"0.1.0\",\"startTime\":\"$Timestamp\",\"contextTier\":null}")
        )
        Assert.Equal(SessionEventPayloadStatus.Valid, nullTier.Status)

        // Nested map value wrong type in session.shutdown -> Invalid
        let badMetrics = SessionEventRecordValidator.ValidatePayload(
            "session.shutdown",
            JsonElement.Parse("{\"shutdownType\":\"routine\",\"totalApiDurationMs\":1,\"sessionStartTime\":1,\"codeChanges\":{\"linesAdded\":0,\"linesRemoved\":0,\"filesModified\":[]},\"modelMetrics\":{\"m\":{\"requests\":{\"count\":\"bad\"},\"usage\":{\"inputTokens\":0,\"outputTokens\":0,\"cacheReadTokens\":0,\"cacheWriteTokens\":0}}}}")
        )
        Assert.Equal(SessionEventPayloadStatus.Invalid, badMetrics.Status)
        Assert.Contains("count", badMetrics.Reason!!, StringComparison.Ordinal)

        // Unknown event type -> UnknownType (not Invalid)
        let unknown = SessionEventRecordValidator.ValidatePayload("future.custom", JsonElement.Parse("{\"any\":1}"))
        Assert.Equal(SessionEventPayloadStatus.UnknownType, unknown.Status)
        Assert.False(SessionEventRecordValidator.IsKnownType("future.custom"))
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
        for branch in doc.RootElement.GetProperty("oneOf").EnumerateArray() {
            let tag = branch.GetProperty("properties").GetProperty("type").GetProperty("const").GetString()!!
            branches[tag] = branch
        }
        Assert.Equal(10, branches.Count)

        for tag in []string{"session.idle", "assistant.idle"} {
            let branch = branches[tag]
            Assert.Equal("stable", branch.GetProperty("stability").GetString())
            Assert.Contains("ephemeral", branch.GetProperty("required").EnumerateArray().Select(e -> e.GetString()!!))
            Assert.Equal(JsonValueKind.True, branch.GetProperty("properties").GetProperty("ephemeral").GetProperty("const").ValueKind)
        }

        for tag in []string{"session.run_settled", "session.holder_registered"} {
            let branch = branches[tag]
            Assert.Equal("experimental", branch.GetProperty("stability").GetString())
            Assert.False(branch.TryGetProperty("required", out _))
        }

        let errorProps = doc.RootElement.GetProperty("definitions").GetProperty("SessionErrorData").GetProperty("properties")
        for diag in []string{"stack", "statusCode", "providerCallId", "url"} {
            Assert.Equal("experimental", errorProps.GetProperty(diag).GetProperty("x-stability").GetString())
        }
    }

    @Fact
    public async func ProductionLifecycleEventsRoundTripAndValidateUnderNativeAotWithZeroWarnings() Task {
        let repoRoot = RepoPaths.FindRepoRoot()
        let contractsProject = Path.Combine(repoRoot, "src", "Galaxy.Contracts", "Galaxy.Contracts.gsproj")
        let workRoot = Path.Combine(repoRoot, "artifacts", "event-union-aot-${Guid.NewGuid():N}")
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
                "    let built = SessionStartEventBuilder().WithSessionId(\"$SessionId\").WithVersion(1).WithProducer(\"galaxy\").WithGalaxyVersion(\"0.1.0\").WithStartTime(\"$Timestamp\").BuildData()\n" +
                "    Check(built.Producer == \"galaxy\", \"builder aot\")\n" +
                "    Console.WriteLine(\"lifecycle-aot-ok\")\n" +
                "}\n"
            File.WriteAllText(Path.Combine(probeDir, "Program.gs"), program)

            let jitDir = Path.Combine(workRoot, "jit")
            let _ = await RunAsync(host, []string{"build", probeDir, "-c", "Release", "-o", jitDir, "-nr:false"})
            let jitOut = await RunAsync(host, []string{Path.Combine(jitDir, "Probe.dll"), goldenFile})
            Assert.Contains("lifecycle-aot-ok", jitOut, StringComparison.Ordinal)

            let nativeDir = Path.Combine(workRoot, "native")
            let publishOut = await RunAsync(host, []string{
                "publish", probeDir, "-c", "Release", "-r", RepoPaths.GetCurrentPortableRid(), "-o", nativeDir,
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
