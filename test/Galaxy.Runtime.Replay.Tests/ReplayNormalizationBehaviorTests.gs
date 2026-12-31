package Galaxy.Runtime.Replay.Tests

import Galaxy.Runtime.Replay
import Galaxy.Base.Strings
import System
import System.Collections.Generic
import System.Diagnostics
import System.Text.Json.Nodes
import Xunit

public class ReplayNormalizationBehaviorTests {
    @Fact
    public func SkillFileSortBreaksSeparatorTiesByOriginalLine() {
        let header = "<skill-context>\nAdditional skill files available if needed:\n"
        let slash = "- /skills/a/b.gs\n"
        let backslash = "- /skills/a\\b.gs\n"
        let footer = "</skill-context>"
        let expected = header + slash + backslash + footer
        for content in []string{expected, header + backslash + slash + footer} {
            let normalized = ReplayRequestNormalizer.NormalizeJson(UserTextFixture(content))
            Assert.Equal(expected, normalized.Messages[0]!!["content"]!!.GetValue[string]())
        }
    }

    @Fact
    public func BothMcpResultEncodingsAliasInCanonicalOrderWithoutTouchingExcludedParts() {
        let a = JsonValue.Create(HashlessMcpBlock("first")).ToJsonString()
        let z = JsonValue.Create(HashlessMcpBlock("second")).ToJsonString()
        let skill = JsonValue.Create(HashlessMcpBlock("third")).ToJsonString()
        let excluded = HashlessMcpBlock("excluded")
        let excludedJson = JsonValue.Create(excluded).ToJsonString()
        let payload = "[{\"type\":\"image\",\"text\":$excludedJson},{\"type\":\"image_url\",\"url\":$excludedJson}," +
            "{\"type\":\"file\",\"text\":$excludedJson},{\"type\":\"tool_reference\",\"text\":$excludedJson}," +
            "[{\"z\":$z,\"a\":$a}],{\"type\":\"text\",\"text\":$skill,\"metadata\":$excludedJson}]"
        let renamed = payload.Replace("first", "other-a", StringComparison.Ordinal)
            .Replace("second", "other-b", StringComparison.Ordinal).Replace("third", "other-c", StringComparison.Ordinal)
        let structured = NormalizeMcpFixture(payload, false).Messages[0]!!["content"]!!
        for encoded in []bool{false, true} {
            let normalized = NormalizeMcpFixture(payload, encoded)
            Assert.True(ReplayRequestComparer.Compare(normalized, NormalizeMcpFixture(renamed, encoded)).IsEqual)
            Assert.Equal("mcp-server-0", normalized.Mappings.McpServerIds["first"])
            Assert.Equal("mcp-server-1", normalized.Mappings.McpServerIds["second"])
            Assert.Equal("mcp-server-2", normalized.Mappings.McpServerIds["third"])
            Assert.False(normalized.Mappings.McpServerIds.ContainsKey("excluded"))
            let content = normalized.Messages[0]!!["content"]!!
            let parts = if encoded { JsonNode.Parse(content.GetValue[string]())!! } else { content }
            Assert.True(JsonNode.DeepEquals(structured, parts))
            for idx in []int32{0, 2, 3} {
                Assert.Equal(excluded, parts[idx]!!["text"]!!.GetValue[string]())
            }
            Assert.Equal(excluded, parts[1]!!["url"]!!.GetValue[string]())
            Assert.Equal(excluded, parts[5]!!["metadata"]!!.GetValue[string]())
        }
    }

    @Fact
    public func NestedMcpAliasesPreserveUnrelatedJsonAndDuplicateValues() {
        let a = ReplayJson.WriteCompact(JsonValue.Create(HashlessMcpBlock("first")))
        let z = ReplayJson.WriteCompact(JsonValue.Create(HashlessMcpBlock("second")))
        let nested = "{ \"z\" : $z, \"dup\" : 1, \"a\" : [$a], \"note\" : \"\\u0041\", \"dup\" : 2 }"
        let expected = nested.Replace(a, ReplayJson.WriteCompact(JsonValue.Create(HashlessMcpBlock("mcp-server-0"))))
            .Replace(z, ReplayJson.WriteCompact(JsonValue.Create(HashlessMcpBlock("mcp-server-1"))))
        let payload = "{\"nested\":" + ReplayJson.WriteCompact(JsonValue.Create(nested)) + "}"
        let changed = payload.Replace(" : 1,", " : 9,")
        for encoded in []bool{false, true} {
            let normalized = NormalizeMcpFixture(payload, encoded)
            let content = normalized.Messages[0]!!["content"]!!
            let obj = if encoded { JsonNode.Parse(content.GetValue[string]())!! } else { content }
            Assert.Equal(expected, obj["nested"]!!.GetValue[string]())
            Assert.False(ReplayRequestComparer.Compare(normalized, NormalizeMcpFixture(changed, encoded)).IsEqual)
        }
    }

    @Fact
    public func NestedMcpJsonPreservesUnicodePaddingAndSkipsOpaqueParts() {
        let excluded = ReplayJson.WriteCompact(JsonValue.Create(HashlessMcpBlock("excluded")))
        let retained = ReplayJson.WriteCompact(JsonValue.Create(HashlessMcpBlock("retained")))
        let aliased = ReplayJson.WriteCompact(JsonValue.Create(HashlessMcpBlock("mcp-server-0")))
        let leading = "\u00a0 "
        let trailing = "\t\u2003"
        let opaque = leading + "{\"text\":$excluded,\"type\":\"image\"}" + trailing
        let visible = leading + "{\"text\":$retained}" + trailing
        let payload = "{\"a\":" + ReplayJson.WriteCompact(JsonValue.Create(opaque)) +
            ",\"b\":" + ReplayJson.WriteCompact(JsonValue.Create(visible)) + "}"
        let normalized = NormalizeMcpFixture(payload, false)
        let content = normalized.Messages[0]!!["content"]!!
        Assert.False(normalized.Mappings.McpServerIds.ContainsKey("excluded"))
        Assert.Equal(opaque, content["a"]!!.GetValue[string]())
        Assert.Equal(leading + "{\"text\":$aliased}" + trailing, content["b"]!!.GetValue[string]())
    }

    @Fact
    public func NoticeRemovalPreservesLineSpacingForLfAndCrlf() {
        for newline in []string{"\n", "\r\n"} {
            for gap in []string{newline, newline + newline} {
                let source = "Before" + gap + "<reminder>transient</reminder>" + gap + "After"
                let normalized = ReplayRequestNormalizer.NormalizeJson(UserTextFixture(source))
                Assert.Equal("Before" + gap + "After", normalized.Messages[0]!!["content"]!!.GetValue[string]())
            }
        }
    }

    @Fact
    public func UnixTypedPathsAndPatchHeadersPreserveLiteralRelativeBackslashes() {
        let options = ReplayNormalizationOptions(workingDirectory: "/repo")
        for tool in []string{"view", "apply_patch"} {
            let a = TypedPathFixture(tool, "dir\\file")
            let b = TypedPathFixture(tool, "dir/file")
            Assert.False(ReplayRequestComparer.CompareRaw(a, b, options).IsEqual)
        }
    }

    @Fact
    public func RelativePathRuleOnlyRewritesUnquotedOrdinaryTokens() {
        let nested = "{\"note\":\"src/My Dir/file\\nname.gs\", \"raw\\\\key\":\"Open \\\"My Dir\\\\src\\\\App.gs\\\" and src\\\\lib\\\\App.gs\", \"work\":\"/checkout/app.gs\"}"
        let nestedExpected = "{\"note\":\"src/My Dir/file\\nname.gs\", \"raw\\\\key\":\"Open \\\"My Dir\\\\src\\\\App.gs\\\" and src/lib/App.gs\", \"work\":\"${ReplayPlaceholders.Workdir}/app.gs\"}"
        for (label, text, expected, isNestedJson) in [](string, string, string, bool){
            ("ordinary tokens", "a\\b\\c src\\lib\\App.gs src/lib\\App.gs", "a/b/c src/lib/App.gs src/lib/App.gs", false),
            ("one separator and dot-relative", "a\\b ..\\src", "a/b ../src", false),
            ("path in prose", "see src\\lib\\a.gs now", "see src/lib/a.gs now", false),
            ("mixed separators", "a/b\\c", "a/b/c", false),
            ("apostrophe in prose", "don't src\\a", "don't src/a", false),
            ("all quote styles", "\"src\\a.gs\" `src\\a.gs` 'src\\a.gs'", "\"src\\a.gs\" `src\\a.gs` 'src\\a.gs'", false),
            ("space starts another token", "src\\my file.gs", "src/my file.gs", false),
            ("quoted and absolute paths", "\"src\\my file.gs\" C:\\a\\b \\\\srv\\share\\a \\a\\b ~\\a", "\"src\\my file.gs\" C:\\a\\b \\\\srv\\share\\a \\a\\b ~\\a", false),
            ("non-path tokens and escaped whitespace", "src\\a.gs:12 (src\\a.gs) escaped\\ src\\a", "src\\a.gs:12 (src\\a.gs) escaped\\ src\\a", false),
            ("quoted paths", "\"src (old)\\lib\\App.gs\" \"My Dir\\src\" 'a\\b' `src\\lib`", "\"src (old)\\lib\\App.gs\" \"My Dir\\src\" 'a\\b' `src\\lib`", false),
            ("quoted prose", "\"say src\\keep.txt verbatim\" \"say /mnt/data\\literal.txt\" \"(/mnt/data\\literal.txt)\"", "\"say src\\keep.txt verbatim\" \"say /mnt/data\\literal.txt\" \"(/mnt/data\\literal.txt)\"", false),
            ("escaped quotes inside quoted prose", "\"say \\\"keep a\\b unchanged\\\"\" c\\d", "\"say \\\"keep a\\b unchanged\\\"\" c/d", false),
            ("punctuated tokens", "src(old)\\lib\\App.gs [src]\\lib\\App.gs src\\lib\\App.gs,", "src(old)\\lib\\App.gs [src]\\lib\\App.gs src\\lib\\App.gs,", false),
            ("rooted tokens", "/mnt/data\\literal.txt C:\\x\\y ~\\data\\a \\\\host\\share\\a \\mnt\\data\\a", "/mnt/data\\literal.txt C:\\x\\y ~\\data\\a \\\\host\\share\\a \\mnt\\data\\a", false),
            ("escaped whitespace continues the rooted token", "cat /mnt/My\\ Dir\\file.txt a\\b", "cat /mnt/My\\ Dir\\file.txt a/b", false),
            ("escaped backslash leaves whitespace as a boundary", "cat /mnt/My\\\\ Dir\\file.txt", "cat /mnt/My\\\\ Dir/file.txt", false),
            ("colon prefix", "prefix:src\\lib\\App.gs C:x\\y", "prefix:src\\lib\\App.gs C:x\\y", false),
            ("escaped nested tool JSON", nested, nestedExpected, true)
        } {
            if !isNestedJson {
                let normalized = ReplayRequestNormalizer.NormalizeJson(UserTextFixture(text))
                let actual = normalized.Messages[0]!!["content"]!!.GetValue[string]()
                Assert.True(expected == actual, "[$label] Expected: $expected\nActual: $actual")
            } else {
                let outer = "{\"nested\":" + JsonValue.Create(text).ToJsonString() + "}"
                for content in []string{outer, JsonValue.Create(outer).ToJsonString()} {
                    let json = "{\"messages\":[{\"role\":\"tool\",\"content\":$content}]}"
                    let normalized = ReplayRequestNormalizer.NormalizeJson(json, ReplayNormalizationOptions(workingDirectory: "/checkout"))
                    let body = normalized.Messages[0]!!["content"]!!
                    let obj = if body is JsonObject { body } else { JsonNode.Parse(body.GetValue[string]())!! }
                    let actual = obj["nested"]!!.GetValue[string]()
                    Assert.True(expected == actual, "[$label] Expected: $expected\nActual: $actual")
                }
                let workdir = ReplayRequestNormalizer.NormalizeJson(UserTextFixture("C:\\x\\y"),
                    ReplayNormalizationOptions(workingDirectory: "C:\\x"))
                Assert.Equal("${ReplayPlaceholders.Workdir}/y", workdir.Messages[0]!!["content"]!!.GetValue[string]())
            }
        }
    }

    @Fact
    public func DecodedNestedJsonReachesTheFixedPointBeforeExtraCallbacks() {
        let nested = "{\"path\":\"src\\\\lib\\\\App.gs\",\"work\":\"\\u002fcheckout/app.gs\"}"
        let encoded = JsonValue.Create(nested).ToJsonString()
        let json = "{\"messages\":[{\"role\":\"tool\",\"name\":\"powershell\",\"content\":{\"nested\":$encoded}}]}"
        let expected = "{\"path\":\"src/lib/App.gs\",\"work\":\"${ReplayPlaceholders.Workdir}/app.gs\"}"
        var invocations = 0
        let observer = ReplayToolResultNormalizer.ForTool("observe", "powershell", text -> {
            invocations += 1
            return text
        })
        let options = ReplayNormalizationOptions(workingDirectory: "/checkout", extraToolNormalizers: []ReplayToolResultNormalizer{observer})
        let normalized = ReplayRequestNormalizer.NormalizeJson(json, options)
        Assert.Equal(expected, normalized.Messages[0]!!["content"]!!["nested"]!!.GetValue[string]())
        Assert.Equal(1, invocations)
        ReplayRequestNormalizer.AssertFixedPoint(normalized, ReplayNormalizationOptions(workingDirectory: "/checkout"), "Decoded nested JSON")
    }

    @Fact
    public func NormalizedToolPayloadsAreNotReclassifiedAsTransportEnvelopes() {
        let malformed = "{\"resultType\":\"success\",\"textResultForLlm\":\"src\\My Dir\\App.gs\"}"
        let inner = "{\"metadata\":\"keep me\",\"resultType\":\"success\",\"textResultForLlm\":\"payload\"}"
        let outer = "{\"resultType\":\"success\",\"textResultForLlm\":" + JsonValue.Create(inner).ToJsonString() + "}"
        let objectPayload = "{\"resultType\":\"success\",\"textResultForLlm\":$inner}"
        for (raw, expected) in [](string, string){(malformed, malformed), (outer, inner), (objectPayload, inner)} {
            let encoded = JsonValue.Create(raw).ToJsonString()
            for multipart in []bool{false, true} {
                let content = if multipart { "[{\"type\":\"text\",\"text\":$encoded}]" } else { encoded }
                let normalized = ReplayRequestNormalizer.NormalizeJson("{\"messages\":[{\"role\":\"tool\",\"content\":$content}]}")
                let body = normalized.Messages[0]!!["content"]!!
                let payload = if multipart { body[0]!!["text"]!! } else { body }
                Assert.Equal(expected, payload.GetValue[string]())
                ReplayRequestNormalizer.AssertFixedPoint(normalized, ReplayNormalizationOptions(), "Transport classification")
            }
        }
    }

    @Fact
    public func BareToolTextPartsUnwrapSuccessEnvelopesAndSortJson() {
        let envelope = "{\"resultType\":\"success\",\"metadata\":\"discard\",\"textResultForLlm\":{\"z\":2,\"a\":1}}"
        let unordered = "{\"z\":4,\"a\":3}"
        let parts = JsonArray(JsonValue.Create(envelope), JsonValue.Create(unordered), JsonValue.Create("Keep this part"))
        let normalized = ReplayRequestNormalizer.NormalizeJson("{\"messages\":[{\"role\":\"tool\",\"content\":$parts}]}")
        let content = normalized.Messages[0]!!["content"]!!
        Assert.Equal("{\"a\":1,\"z\":2}", content[0]!!.GetValue[string]())
        Assert.Equal("{\"a\":3,\"z\":4}", content[1]!!.GetValue[string]())
        Assert.Equal("Keep this part", content[2]!!.GetValue[string]())
        ReplayRequestNormalizer.AssertFixedPoint(normalized, ReplayNormalizationOptions(), "Bare tool text parts")
    }

    private func TypedPathFixture(tool string, path string) string {
        let args = JsonObject()
        if tool == "apply_patch" {
            args["input"] = JsonValue.Create("*** Begin Patch\n*** Update File: $path\n*** End Patch")
        } else {
            args["path"] = JsonValue.Create(path)
        }
        return "{\"messages\":[{\"role\":\"assistant\",\"tool_calls\":[{\"id\":\"call\",\"type\":\"function\"," +
            "\"function\":{\"name\":\"$tool\",\"arguments\":${JsonValue.Create(args.ToJsonString()).ToJsonString()}}}]}]}"
    }

    @Fact
    public func AgentAliasingDoesNotManufactureAnInterruption() {
        for aborted in []string{InterfaceStrings.Format(StringKeys.S05_033), InterfaceStrings.Format(StringKeys.S18_019)} {
            let args = JsonValue.Create("{\"name\":${JsonValue.Create(aborted).ToJsonString()}}").ToJsonString()
            let prefix = "{\"messages\":[{\"role\":\"assistant\",\"tool_calls\":[{\"id\":\"task\",\"type\":\"function\"," +
                "\"function\":{\"name\":\"task\",\"arguments\":$args}}]}," +
                "{\"role\":\"tool\",\"tool_call_id\":\"task\",\"content\":\"agent_id: raw-agent\"},"
            let request = prefix + "{\"role\":\"tool\",\"content\":\"raw-agent\"}]}"
            let interrupted = prefix + "{\"role\":\"tool\",\"content\":${JsonValue.Create(aborted).ToJsonString()}}]}"
            let normalized = ReplayRequestNormalizer.NormalizeJson(request)
            Assert.Equal(aborted, normalized.Messages[2]!!["content"]!!.GetValue[string]())
            Assert.False(ReplayRequestComparer.CompareRaw(request, interrupted).IsEqual)
            let genuine = ReplayRequestNormalizer.NormalizeJson(interrupted)
            let diff = ReplayRequestComparer.Compare(ReplayRequestNormalizer.Normalize(normalized.ToReplayInput()),
                ReplayRequestNormalizer.Normalize(genuine.ToReplayInput()))
            Assert.False(diff.IsEqual)
        }
    }

    @Fact
    public func LateResultNormalizerCannotEraseInterruptionProvenance() {
        let canonical = InterfaceStrings.Format(StringKeys.S18_019)
        let options = ReplayNormalizationOptions(extraToolNormalizers: []ReplayToolResultNormalizer{
            ReplayToolResultNormalizer.ForTool("collision", "view", _ -> canonical)
        })
        let input = "{\"messages\":[{\"role\":\"tool\",\"name\":\"view\",\"content\":"
        let genuine = input + JsonValue.Create(canonical).ToJsonString() + "}]}"
        Assert.False(ReplayRequestComparer.CompareRaw(input + "\"ordinary\"}]}", genuine, options).IsEqual)
    }

    @Fact
    public func RawComparisonPreflightDoesNotCallStatefulNormalizers() {
        var invocations = 0
        let callback = ReplayToolResultNormalizer.ForAllTools("stateful", _ -> {
            invocations += 1
            return if invocations <= 2 { "same" } else { "extra invocation $invocations" }
        })
        let options = ReplayNormalizationOptions(extraToolNormalizers: []ReplayToolResultNormalizer{callback})
        let json = "{\"messages\":[{\"role\":\"tool\",\"content\":\"original\"}]}"
        Assert.True(ReplayRequestComparer.CompareRaw(json, json, options).IsEqual)
        Assert.Equal(2, invocations)
    }

    @Fact
    public func EditingExposedJsonCannotMisalignInterruptionProvenance() {
        let interrupted = JsonValue.Create(InterfaceStrings.Format(StringKeys.S18_019)).ToJsonString()
        let json = "{\"messages\":[{\"role\":\"tool\",\"content\":$interrupted}," +
            "{\"role\":\"tool\",\"content\":\"ordinary\"}],\"response_format\":{\"type\":\"json_object\"}}"
        let expected = ReplayRequestNormalizer.NormalizeJson(json)
        let actual = ReplayRequestNormalizer.NormalizeJson(json)
        let messages = actual.Messages
        messages[1]!!["content"] = JsonValue.Create("edited")
        messages.RemoveAt(0)
        actual.ResponseFormat!!["type"] = JsonValue.Create("text")
        Assert.True(ReplayRequestComparer.Compare(expected, actual).IsEqual)

        let input = actual.ToReplayInput()
        let body = input.Body
        let replayMessages = body["messages"]!!.AsArray()
        replayMessages[1]!!["content"] = JsonValue.Create("edited")
        replayMessages.RemoveAt(0)
        Assert.True(ReplayRequestComparer.Compare(expected, ReplayRequestNormalizer.Normalize(input)).IsEqual)
    }

    @Fact
    public func ASecondPlanMarkerIsLiteralOnBothPasses() {
        let normalized = ReplayRequestNormalizer.NormalizeJson(UserTextFixture("[[PLAN]] [[PLAN]] Instructions"))
        Assert.Equal("[[PLAN]] Instructions", normalized.Messages[0]!!["content"]!!.GetValue[string]())
    }

    @Fact
    public func SkillFrontmatterOnlyStartsAtTheBodyHeader() {
        let example = "Base directory for this skill: /example\n---\nexample: yes\n---\n"
        let body = "<skill-context>\nExample:\n$example</skill-context>"
        let header = "<skill-context>\nBase directory for this skill: /actual\n"
        let adjacentFence = "---\nexample: yes\n---\n"
        for (raw, expected) in [](string, string){
            (body, body),
            (header + "---\n---\n" + adjacentFence + "</skill-context>", header + adjacentFence + "</skill-context>")
        } {
            let normalized = ReplayRequestNormalizer.NormalizeJson(UserTextFixture(raw))
            Assert.Equal(expected, normalized.Messages[0]!!["content"]!!.GetValue[string]())
        }
    }

    @Fact
    public func FreeTextPathsDoNotMatchInsideMarkupOrIdentifiers() {
        for workdir in []string{"/workspace", "C:\\", "C:\\workspace", "\\\\HOST\\share"} {
            let text = "</$workdir> tag=<$workdir> identifier$workdir real \"$workdir\""
            let normalized = ReplayRequestNormalizer.NormalizeJson(UserTextFixture(text), ReplayNormalizationOptions(workingDirectory: workdir))
            Assert.Equal("</$workdir> tag=<$workdir> identifier$workdir real \"${ReplayPlaceholders.Workdir}\"",
                normalized.Messages[0]!!["content"]!!.GetValue[string]())
        }
        let relative = "tag=<path\\to\\file.gs>; path\\to\\file.gs"
        let normalized = ReplayRequestNormalizer.NormalizeJson(UserTextFixture(relative))
        Assert.Equal("tag=<path\\to\\file.gs>; path/to/file.gs", normalized.Messages[0]!!["content"]!!.GetValue[string]())
    }

    @Fact
    public func SpillAndClearedFallbacksKeepQuotedPathsWhole() {
        let spill = "Saved at \"/home/Jane Doe/session-state/temp/123-galaxy-tool-output-abc.txt\""
        let cleared = "<cleared_tool_result>Saved at '/home/Jane Doe/session-state/id/cleared-results/view output.txt'</cleared_tool_result>"
        let payload = "{\"messages\":[{\"role\":\"tool\",\"content\":${JsonValue.Create(spill).ToJsonString()}}," +
            "{\"role\":\"tool\",\"content\":${JsonValue.Create(cleared).ToJsonString()}}]}"
        let normalized = ReplayRequestNormalizer.NormalizeJson(payload)
        Assert.Equal("Saved at \"${ReplayPlaceholders.SpillFilePath}\"", normalized.Messages[0]!!["content"]!!.GetValue[string]())
        Assert.Equal("<cleared_tool_result>Saved at '${ReplayPlaceholders.ClearedResultsPath}view output.txt'</cleared_tool_result>",
            normalized.Messages[1]!!["content"]!!.GetValue[string]())
    }

    @Fact
    public func ClearedOutputNoticeUsesTheWholeCatalogPathSlot() {
        let canonical = ReplayPlaceholders.ClearedResultsPath + "view output.txt"
        for path in []string{"C:\\Users\\Jane Doe\\session-state\\abc\\cleared-results\\view output.txt",
            "/home/John Doe/session-state/xyz/cleared-results/view output.txt"} {
            for quote in []string{"", "'"} {
                let raw = InterfaceStrings.Format(StringKeys.S18_061,
                    []StringSlot{StringSlot("path", quote + path + quote)})
                let expected = "<cleared_tool_result>\n" + raw.Replace(path, canonical) + "\n</cleared_tool_result>"
                let input = "<cleared_tool_result>\n" + raw + "\n</cleared_tool_result>"
                let json = "{\"messages\":[{\"role\":\"tool\",\"content\":" + JsonValue.Create(input).ToJsonString() + "}]}"
                Assert.Equal(expected, ReplayRequestNormalizer.NormalizeJson(json).Messages[0]!!["content"]!!.GetValue[string]())
            }
        }
    }

    @Fact
    public func ConfiguredSessionDoesNotTruncateTheClearedOutputPathSlot() {
        let canonical = ReplayPlaceholders.ClearedResultsPath + "My Dir (old)/file.txt"
        for session in []string{"C:\\checkout\\session-state\\s1", "C:\\checkout\\custom-runs\\s1"} {
            for workdir in []string{"", "C:\\checkout"} {
                let options = ReplayNormalizationOptions(workingDirectory: workdir, sessionDirectory: session)
                let windowsPath = session + "\\cleared-results\\My Dir (old)\\file.txt"
                for path in []string{windowsPath, windowsPath.Replace('\\', '/')} {
                    let raw = InterfaceStrings.Format(StringKeys.S18_061,
                        []StringSlot{StringSlot("path", path)})
                    let input = "<cleared_tool_result>\n" + raw + "\n</cleared_tool_result>"
                    let json = "{\"messages\":[{\"role\":\"tool\",\"content\":" + JsonValue.Create(input).ToJsonString() + "}]}"
                    Assert.Equal(input.Replace(path, canonical),
                        ReplayRequestNormalizer.NormalizeJson(json, options).Messages[0]!!["content"]!!.GetValue[string]())
                }
            }
        }
    }

    @Fact
    public func UnixClearedOutputPathsPreserveLiteralBackslashesWithOrWithoutASessionDirectory() {
        let session = "/checkout/session-state/s1"
        for configuredSession in []string{"", session} {
            for workdir in []string{"", "/checkout"} {
                let options = ReplayNormalizationOptions(workingDirectory: workdir, sessionDirectory: configuredSession)
                for name in []string{"copy\\1.txt", "copy/1.txt"} {
                    let path = "$session/cleared-results/$name"
                    let raw = InterfaceStrings.Format(StringKeys.S18_061,
                        []StringSlot{StringSlot("path", path)})
                    let input = "<cleared_tool_result>\n" + raw + "\n</cleared_tool_result>"
                    let json = "{\"messages\":[{\"role\":\"tool\",\"content\":" + JsonValue.Create(input).ToJsonString() + "}]}"
                    Assert.Equal(input.Replace(path, ReplayPlaceholders.ClearedResultsPath + name),
                        ReplayRequestNormalizer.NormalizeJson(json, options).Messages[0]!!["content"]!!.GetValue[string]())
                }
            }
        }
    }

    @Fact
    public func TruncatedClearedResultBlocksDoNotRewriteTheirContents() {
        let text = string.Concat(System.Linq.Enumerable.Repeat("<cleared_tool_result>", 8192)) +
            "Saved at /checkout/session-state/s1/cleared-results/copy.txt"
        let encoded = JsonValue.Create(text).ToJsonString()
        let normalized = ReplayRequestNormalizer.NormalizeJson("{\"messages\":[{\"role\":\"tool\",\"content\":$encoded}]}")
        Assert.Equal(text, normalized.Messages[0]!!["content"]!!.GetValue[string]())
    }

    @Fact
    public func RunningReadAgentSentencePreservesItsPeriodAfterRemovingADottedModel() {
        let fields = "agent_id: ext-1, agent_type: explore, status: running, description: Scan, elapsed: 3s, total_turns: 1"
        let bare = InterfaceStrings.Format(StringKeys.SX_045, 2, []StringSlot{StringSlot("status_text", fields)})
        let withModel = InterfaceStrings.Format(StringKeys.SX_045, 2, []StringSlot{
            StringSlot("status_text", fields + ", model: example-4.6")
        })
        let normalized = NormalizeReadAgentFixture(withModel, "", false)
        Assert.True(ReplayRequestComparer.Compare(NormalizeReadAgentFixture(bare, "", false), normalized).IsEqual)
        Assert.EndsWith(", elapsed: 0s, total_turns: 0.", normalized.Messages[0]!!["content"]!!.GetValue[string]())
    }

    @Theory
    @InlineData("{}")
    @InlineData("{\"messages\":null}")
    @InlineData("{\"messages\":\"broken\"}")
    @InlineData("{\"messages\":{}}")
    public func InvalidMessagesAreRejectedByAllRequestEntryPoints(json string) {
        let body = JsonNode.Parse(json)!!.AsObject()
        let input = ReplayRequestInput(body)
        let jsonError = Assert.Throws[ArgumentException](() -> {
            let _ = Galaxy.Runtime.Replay.ReplayRequestNormalizer.NormalizeJson(json)
        })
        let objectError = Assert.Throws[ArgumentException](() -> {
            let _ = Galaxy.Runtime.Replay.ReplayRequestNormalizer.Normalize(input)
        })
        let compareError = Assert.Throws[ArgumentException](() -> {
            let _ = Galaxy.Runtime.Replay.ReplayRequestComparer.CompareRaw(json, "{\"messages\":[]}")
        })
        Assert.Contains("'messages' array", jsonError.Message)
        Assert.Equal(jsonError.Message, objectError.Message)
        Assert.Equal(jsonError.Message, compareError.Message)
    }

    @Theory
    @InlineData("\n")
    @InlineData("\r\n")
    public func EmptyFrontmatterDoesNotConsumeInstructionsBeforeALaterHorizontalRule(newline string) {
        let opening = "<skill-context>\nBase directory for this skill: /skill\n"
        let instructions = "Keep these instructions.\n---\nAnd these.\n</skill-context>"
        let input = UserTextFixture(opening + "---" + newline + "---" + newline + instructions)
        let normalized = ReplayRequestNormalizer.NormalizeJson(input)
        Assert.Equal(opening + instructions, normalized.Messages[0]!!["content"]!!.GetValue[string]())
    }

    @Fact
    public func UnixRootWorkdirAliasesStandaloneAndQuotedRootsButNotDivision() {
        let root = ReplayNormalizationOptions(workingDirectory: "/")
        for pair in [](string, string){
            ("/", ReplayPlaceholders.Workdir),
            ("Working directory: /", "Working directory: ${ReplayPlaceholders.Workdir}"),
            ("Working directory: \"/\" and '/' and `/`.", "Working directory: \"${ReplayPlaceholders.Workdir}\" and '${ReplayPlaceholders.Workdir}' and `${ReplayPlaceholders.Workdir}`."),
            ("Compute a / b; mismatched quotes: '/\".", "Compute a / b; mismatched quotes: '/\".")
        } {
            let normalized = ReplayRequestNormalizer.NormalizeJson(UserTextFixture(pair.Item1), root)
            Assert.Equal(pair.Item2, normalized.Messages[0]!!["content"]!!.GetValue[string]())
        }
        let other = ReplayNormalizationOptions(workingDirectory: "/repo")
        Assert.True(ReplayRequestComparer.Compare(
            ReplayRequestNormalizer.NormalizeJson(UserTextFixture("Working directory: \"/\""), root),
            ReplayRequestNormalizer.NormalizeJson(UserTextFixture("Working directory: \"/repo\""), other)).IsEqual)
    }

    @Theory
    @InlineData("//usr/include/file.gs", false)
    @InlineData("/usr/include/file.gs", true)
    @InlineData("/-repo/file.gs", true)
    public func UnixRootUsesConsistentPrefixesInTextAndTypedPaths(path string, alias bool) {
        let root = ReplayNormalizationOptions(workingDirectory: "/")
        AssertTextAndTypedPath(path, if alias { ReplayPlaceholders.Workdir + path } else { path }, root)
    }

    @Fact
    public func UnixWorkingDirectoryWhitespaceIsPartOfThePath() {
        let options = ReplayNormalizationOptions(workingDirectory: "/repo ")
        AssertTextAndTypedPath("/repo /file.gs", ReplayPlaceholders.Workdir + "/file.gs", options)
        AssertTextAndTypedPath("/repo/file.gs", "/repo/file.gs", options)
    }

    @Fact
    public func WindowsSeparatorsDoNotMatchAUnixWorkdir() {
        let options = ReplayNormalizationOptions(workingDirectory: "/repo")
        AssertTextAndTypedPath("\\repo\\file.gs", "\\repo\\file.gs", options)
    }

    private func AssertTextAndTypedPath(path string, expected string, options ReplayNormalizationOptions) {
        let quoted = ReplayRequestNormalizer.NormalizeJson(UserTextFixture("Open \"$path\""), options)
        let typed = ReplayRequestNormalizer.NormalizeJson(TypedPathFixture("view", path), options)
        Assert.Equal("Open \"$expected\"", quoted.Messages[0]!!["content"]!!.GetValue[string]())
        let args = typed.Messages[0]!!["tool_calls"]!![0]!!["function"]!!["arguments"]!!.GetValue[string]()
        Assert.Equal(expected, JsonNode.Parse(args)!!["path"]!!.GetValue[string]())
        ReplayRequestNormalizer.AssertFixedPoint(quoted, options, path)
        ReplayRequestNormalizer.AssertFixedPoint(typed, options, path)
    }

    @Fact
    public func FrontmatterClosingFenceMustOccupyAWholeLine() {
        let prefix = "<skill-context>\nBase directory for this skill: /skill\n\n---\n"
        let a = UserTextFixture(prefix + "name: alpha\n---not a fence\n</skill-context>")
        let b = UserTextFixture(prefix + "name: beta\n---not a fence\n</skill-context>")
        Assert.False(ReplayRequestComparer.CompareRaw(a, b).IsEqual)
        Assert.Contains("---not a fence", ReplayRequestNormalizer.NormalizeJson(a).Messages[0]!!["content"]!!.GetValue[string]())
    }

    @Fact
    public func ReadAgentPreservesCounterLikeTextInsideTheQuotedIntent() {
        let header = "Agent is still running. agent_id: ext-1, agent_type: explore, status: running, description: Scan, elapsed: 3s, total_turns: 1"
        let a = header + ", current_intent: \"check, elapsed: 88s, total_turns: 99, model: alpha\""
        let b = a.Replace("alpha", "beta", StringComparison.Ordinal)
        let expected = NormalizeReadAgentFixture(a, "", false)
        Assert.False(ReplayRequestComparer.Compare(expected, NormalizeReadAgentFixture(b, "", false)).IsEqual)
        Assert.Contains(", elapsed: 0s, total_turns: 0, current_intent: \"check, elapsed: 88s, total_turns: 99, model: alpha\"",
            expected.Messages[0]!!["content"]!!.GetValue[string]())
    }

    @Fact
    public func ReadAgentOnlyStripsStandaloneTurnSeparators() {
        let header = "Agent completed. agent_id: ext-1, agent_type: explore, status: completed, description: Scan, elapsed: 3s, total_turns: 1"
        let expected = NormalizeReadAgentFixture(header, "[Turn 0]\r\n[Turn 1]inspect this", false)
        Assert.Contains("\n\n[Turn 1]inspect this", expected.Messages[0]!!["content"]!!.GetValue[string]())
        Assert.False(ReplayRequestComparer.Compare(expected, NormalizeReadAgentFixture(header, "inspect this", false)).IsEqual)
    }

    @Fact
    public func ReadAgentPreservesTurnSeparatorsInsideMemoryBlocks() {
        let header = "Agent completed. agent_id: ext-1, agent_type: explore, status: completed, description: Scan, elapsed: 3s, total_turns: 1"
        let memory = "<memories>\r\n[Turn 2]\r\nKeep this.\r\n</memories>"
        let result = NormalizeReadAgentFixture(header, "[Turn 1]\r\n" + memory + "\r\n[Turn 3]\r\nDone", false)
        let content = result.Messages[0]!!["content"]!!.GetValue[string]()
        Assert.EndsWith("\n\n" + memory + "\r\nDone", content)
        Assert.DoesNotContain("[Turn 1]", content)
        Assert.DoesNotContain("[Turn 3]", content)
    }

    @Fact
    public func ReadAgentTrimExceptionDoesNotApplyToReadAgentLookalikesFromView() {
        let header = "Agent completed. agent_id: example, agent_type: explore, status: completed, description: Scan, elapsed: 9s, total_turns: 1"
        let padded = "\r\n" + header + "\r\n"
        for tool in []string{"view", "read_agent"} {
            let prefix = "{\"messages\":[{\"role\":\"assistant\",\"tool_calls\":[{\"id\":\"call\",\"type\":\"function\"," +
                "\"function\":{\"name\":\"$tool\",\"arguments\":\"{}\"}}]},{\"role\":\"tool\",\"tool_call_id\":\"call\",\"content\":"
            let raw = prefix + JsonValue.Create(padded).ToJsonString() + "}]}"
            let result = ReplayRequestNormalizer.NormalizeJson(raw)
            let expected = if tool == "view" { header } else { padded }
            Assert.Equal(expected, result.Messages[1]!!["content"]!!.GetValue[string]())
            ReplayRequestNormalizer.AssertFixedPoint(result, ReplayNormalizationOptions(), "$tool trim behavior")
        }
    }

    @Fact
    public func ReadAgentCanonicalizesCountersWithACommaInTheAgentAlias() {
        let status = "Agent completed. agent_id: raw-agent, agent_type: explore, status: completed, description: Scan, elapsed: 9s, total_turns: 1"
        let body = "Agent completed. agent_id: example, agent_type: explore, status: completed, description: Body, elapsed: 7s, total_turns: 4"
        let content = JsonArray(JsonValue.Create(status), JsonValue.Create(body)).ToJsonString()
        let request = "{\"messages\":[{\"role\":\"assistant\",\"tool_calls\":[{\"id\":\"task\",\"type\":\"function\"," +
            "\"function\":{\"name\":\"task\",\"arguments\":\"{\\\"name\\\":\\\"Build, test\\\"}\"}}]}," +
            "{\"role\":\"tool\",\"tool_call_id\":\"task\",\"content\":\"Started agent_id: raw-agent\"}," +
            "{\"role\":\"tool\",\"name\":\"read_agent\",\"content\":$content}]}"
        let normalized = ReplayRequestNormalizer.NormalizeJson(request)
        let parts = normalized.Messages[2]!!["content"]!!
        Assert.Equal("Agent completed. agent_id: Build, test, agent_type: explore, status: completed, description: Scan, elapsed: 0s, total_turns: 0",
            parts[0]!!.GetValue[string]())
        Assert.Equal(body, parts[1]!!.GetValue[string]())
        ReplayRequestNormalizer.AssertFixedPoint(normalized, ReplayNormalizationOptions(), "Read-agent alias with a comma")
    }

    @Fact
    public func ReadAgentRejectsALargeNearMissWithoutRetryingIdBoundaries() {
        let line = System.Text.StringBuilder("Agent completed. agent_id: first, agent_type: explore, status: completed, description: ")
        while line.Length < 256 * 1024 {
            let _ = line.Append("text, agent_type: explore, status: completed, description: ")
        }
        let (_, _, fields) = ReadAgentStatusHeader.MatchFields(line.ToString(), out let fieldParses)
        Assert.False(fields?.Success ?? false)
        Assert.Equal(1, fieldParses)
    }

    @Fact
    public func ReadAgentKeepsTheRawIdForAliasesThatWouldAlterTheHeader() {
        let status = "Agent completed. agent_id: raw-agent, agent_type: explore, status: completed, description: Scan, elapsed: 9s, total_turns: 1"
        let encodedStatus = JsonValue.Create(status).ToJsonString()
        for alias in []string{"Build\ntest", "status: idle", "Build, agent_type: test"} {
            let args = "{\"name\":" + JsonValue.Create(alias).ToJsonString() + "}"
            let encodedArgs = JsonValue.Create(args).ToJsonString()
            let request = "{\"messages\":[{\"role\":\"assistant\",\"tool_calls\":[{\"id\":\"task\",\"type\":\"function\"," +
                "\"function\":{\"name\":\"task\",\"arguments\":$encodedArgs}}]}," +
                "{\"role\":\"tool\",\"tool_call_id\":\"task\",\"content\":\"Started agent_id: raw-agent\"}," +
                "{\"role\":\"tool\",\"name\":\"read_agent\",\"content\":$encodedStatus}]}"
            let normalized = ReplayRequestNormalizer.NormalizeJson(request)
            Assert.Equal(alias, normalized.Mappings.AgentIds["raw-agent"])
            Assert.Equal(status.Replace("elapsed: 9s, total_turns: 1", "elapsed: 0s, total_turns: 0"),
                normalized.Messages[2]!!["content"]!!.GetValue[string]())
            ReplayRequestNormalizer.AssertFixedPoint(normalized, ReplayNormalizationOptions(), "Unsafe read-agent alias")
        }
    }

    @Fact
    public func OnlyTaskOriginResultsDiscardRecognizedStartSentenceTails() {
        let start = AgentResultText("raw-first", true)
        let text = JsonNode.Parse(start)!!.GetValue[string]()
        for tool in []string{"task", "view"} {
            let a = AgentStartFixture(tool, text + " Detail A.")
            let b = AgentStartFixture(tool, text + " Detail B.")
            Assert.Equal(tool == "task", ReplayRequestComparer.CompareRaw(a, b).IsEqual)
        }
    }

    private func AgentStartFixture(tool string, text string) string ->
        "{\"messages\":[{\"role\":\"assistant\",\"tool_calls\":[{\"id\":\"start\",\"type\":\"function\"," +
        "\"function\":{\"name\":\"$tool\",\"arguments\":\"{}\"}}]},{\"role\":\"tool\",\"tool_call_id\":\"start\"," +
        "\"content\":${JsonValue.Create(text).ToJsonString()}}]}"

    @Fact
    public func PublicCompareRawPreservesNestedWorkdirTailsAndUsesOptionsOnBothSides() {
        let opts = ReplayNormalizationOptions(workingDirectory: "/repo")
        let raw = UserTextFixture("Read /repo/repo/App.gs")
        let canonical = UserTextFixture("Read ${ReplayPlaceholders.Workdir}/repo/App.gs")
        Assert.True(ReplayRequestComparer.CompareRaw(raw, canonical, opts).IsEqual)
        Assert.True(ReplayRequestComparer.CompareRaw(canonical, raw, opts).IsEqual)
        let normalized = ReplayRequestNormalizer.NormalizeJson(raw, opts)
        Assert.Equal("Read ${ReplayPlaceholders.Workdir}/repo/App.gs", normalized.Messages[0]!!["content"]!!.GetValue[string]())
    }

    private func UserTextFixture(text string) string ->
        "{\"messages\":[{\"role\":\"user\",\"content\":${JsonValue.Create(text).ToJsonString()}}]}"

    @Fact
    public func SplitSkillContextMatchesScalarAndKeepsStructuredBoundaries() {
        let opening = HashlessMcpBlock("srv").Split(">Instructions", StringSplitOptions.None)[0] + ">"
        let body = "Base directory for this skill: /skill\n---\nname: local\n---\nAdditional skill files available if needed:\n- z.md\n- a.md"
        let closing = "</skill-context>"
        let parts = JsonArray(JsonValue.Create(opening), JsonValue.Create(body), JsonValue.Create(closing))
        let request = "{\"messages\":[{\"role\":\"user\",\"content\":${parts.ToJsonString()}}]}"
        let scalar = UserTextFixture(opening + "\n" + body + "\n" + closing)
        let normalized = ReplayRequestNormalizer.NormalizeJson(request)
        Assert.True(ReplayRequestComparer.Compare(normalized, ReplayRequestNormalizer.NormalizeJson(scalar)).IsEqual)
        let result = normalized.Messages[0]!!["content"]!!.GetValue[string]()
        Assert.Contains("server-id=\"mcp-server-0\"", result)
        Assert.Contains("Additional skill files available if needed:\n- a.md\n- z.md", result)
        Assert.DoesNotContain("name: local", result)

        let image = JsonNode.Parse("{\"type\":\"image_url\",\"image_url\":{\"url\":\"data:image/png;base64,AAAA\"}}")
        for boundary in []JsonNode?{image, JsonValue.Create("[image]"), JsonValue.Create("{\"value\":\"structured\"}")} {
            let structured = JsonArray(JsonValue.Create(opening), boundary, JsonValue.Create(closing))
            let bounded = ReplayRequestNormalizer.NormalizeJson("{\"messages\":[{\"role\":\"user\",\"content\":${structured.ToJsonString()}}]}")
            Assert.Contains("server-id=\"srv\"", bounded.Messages[0]!!["content"]!!.GetValue[string]())
        }
        let memory = JsonArray(JsonValue.Create("<memories>"), JsonValue.Create(opening), JsonValue.Create(body),
            JsonValue.Create(closing), JsonValue.Create("</memories>"))
        let protectedResult = ReplayRequestNormalizer.NormalizeJson("{\"messages\":[{\"role\":\"user\",\"content\":${memory.ToJsonString()}}]}")
        Assert.Equal("<memories>\n$opening\n$body\n$closing\n</memories>", protectedResult.Messages[0]!!["content"]!!.GetValue[string]())
    }

    @Fact
    public func ClearedPathsUseConfiguredSessionBelowWorkdirBeforeAndAfterAliasing() {
        let raw = ClearedPathFixture("/repo/runs/run-42")
        let aliased = ClearedPathFixture("${ReplayPlaceholders.Workdir}/runs/run-42")
        let options = ReplayNormalizationOptions(workingDirectory: "/repo", sessionDirectory: "/repo/runs/run-42")
        let expected = ReplayRequestNormalizer.NormalizeJson(raw, options)
        Assert.Contains("/session-state/cleared-results/001-view.txt", expected.Messages[0]!!["content"]!!.GetValue[string]())
        Assert.True(ReplayRequestComparer.CompareRaw(raw, aliased, options).IsEqual)
        let other = ReplayRequestNormalizer.NormalizeJson(ClearedPathFixture("/other/run-99"),
            ReplayNormalizationOptions(workingDirectory: "/elsewhere", sessionDirectory: "/other/run-99"))
        Assert.True(ReplayRequestComparer.Compare(expected, other).IsEqual)
    }

    private func ClearedPathFixture(session string) string ->
        "{\"messages\":[{\"role\":\"tool\",\"content\":${JsonValue.Create("<cleared_tool_result>Saved at $session/cleared-results/001-view.txt</cleared_tool_result>").ToJsonString()}}]}"

    @Fact
    public func ToolArgumentRulesTraverseNestedArraysWithoutConfusingCommandsWithPathFields() {
        let args = "{\"commands\":[[\"cat /repo/a.gs\"]],\"groups\":[[{\"path\":\"/repo/b.gs\",\"paths\":[[\"/repo/c.gs\"]]}]]}"
        let request = "{\"messages\":[{\"role\":\"assistant\",\"tool_calls\":[{\"id\":\"x\",\"type\":\"function\"," +
            "\"function\":{\"name\":\"view\",\"arguments\":${JsonValue.Create(args).ToJsonString()}}}]}]}"
        let normalized = ReplayRequestNormalizer.NormalizeJson(request, ReplayNormalizationOptions(workingDirectory: "/repo"))
        let actual = JsonNode.Parse(normalized.Messages[0]!!["tool_calls"]!![0]!!["function"]!!["arguments"]!!.GetValue[string]())!!
        Assert.Equal("cat ${ReplayPlaceholders.Workdir}/a.gs", actual["commands"]!![0]!![0]!!.GetValue[string]())
        Assert.Equal("${ReplayPlaceholders.Workdir}/b.gs", actual["groups"]!![0]!![0]!!["path"]!!.GetValue[string]())
        Assert.Equal("${ReplayPlaceholders.Workdir}/c.gs", actual["groups"]!![0]!![0]!!["paths"]!![0]!![0]!!.GetValue[string]())
    }

    @Fact
    public func UnixAbsolutePathsProtectPunctuationAndUnicodeWithoutCollapsingRelativePaths() {
        let text = "Read /repo/a+name\\b.gs, /repo/a+name/b.gs, /資料/App.gs and 資料/App.gs"
        let encoded = JsonValue.Create(text).ToJsonString()
        let input = "{\"messages\":[{\"role\":\"user\",\"content\":$encoded}]}"
        let unix = ReplayRequestNormalizer.NormalizeJson(input, ReplayNormalizationOptions(workingDirectory: "/repo"))
        Assert.Equal("Read ${ReplayPlaceholders.Workdir}/a+name\\b.gs, ${ReplayPlaceholders.Workdir}/a+name/b.gs, /資料/App.gs and 資料/App.gs",
            unix.Messages[0]!!["content"]!!.GetValue[string]())
        let root = ReplayRequestNormalizer.NormalizeJson(input, ReplayNormalizationOptions(workingDirectory: "/"))
        Assert.Equal("Read ${ReplayPlaceholders.Workdir}/repo/a+name\\b.gs, ${ReplayPlaceholders.Workdir}/repo/a+name/b.gs, ${ReplayPlaceholders.Workdir}/資料/App.gs and 資料/App.gs",
            root.Messages[0]!!["content"]!!.GetValue[string]())
    }

    @Fact
    public func QuotedPathsWithSpacesAndAdjacentListEntriesUseTheSameWorkdirTokens() {
        let unixText = JsonValue.Create("Paths: /repo/a,/repo/b; open \"/repo/my folder/README\"").ToJsonString()
        let winText = JsonValue.Create("Paths: C:\\repo\\a,C:\\repo\\b; open \"C:\\repo\\my folder\\README\"").ToJsonString()
        let unix = ReplayRequestNormalizer.NormalizeJson("{\"messages\":[{\"role\":\"user\",\"content\":$unixText}]}",
            ReplayNormalizationOptions(workingDirectory: "/repo"))
        let win = ReplayRequestNormalizer.NormalizeJson("{\"messages\":[{\"role\":\"user\",\"content\":$winText}]}",
            ReplayNormalizationOptions(workingDirectory: "C:\\repo"))
        Assert.Equal("Paths: ${ReplayPlaceholders.Workdir}/a,${ReplayPlaceholders.Workdir}/b; open \"${ReplayPlaceholders.Workdir}/my folder/README\"",
            win.Messages[0]!!["content"]!!.GetValue[string]())
        Assert.True(ReplayRequestComparer.Compare(unix, win).IsEqual)
    }

    @Fact
    public func DriveRelativeCwdDoesNotAliasToTheDriveRoot() {
        let opts = ReplayNormalizationOptions(workingDirectory: "C:\\")
        let prefix = "{\"messages\":[{\"role\":\"assistant\",\"tool_calls\":[{\"id\":\"c\",\"type\":\"function\",\"function\":{\"name\":\"bash\",\"arguments\":"
        let suffix = "}}]}]}"
        let relative = JsonValue.Create("{\"cwd\":\"C:\"}").ToJsonString()
        let absolute = JsonValue.Create("{\"cwd\":\"C:\\\\\"}").ToJsonString()
        let compared = ReplayRequestComparer.CompareRaw(prefix + absolute + suffix, prefix + relative + suffix, opts)
        Assert.False(compared.IsEqual)
        Assert.Contains("C:", compared.Differences[0].Actual, StringComparison.Ordinal)
    }

    @Fact
    public func ImagesRemainNoticeBoundariesAfterFlattening() {
        let input = "{\"messages\":[{\"role\":\"user\",\"content\":[\"<reminder>before image\"," +
            "{\"type\":\"image_url\",\"image_url\":{\"url\":\"data:image/png;base64,AAAA\"}},\"after image</reminder>\"]}]}"
        let normalized = ReplayRequestNormalizer.NormalizeJson(input)
        Assert.Equal("<reminder>before image\n[image]\nafter image</reminder>", normalized.Messages[0]!!["content"]!!.GetValue[string]())
        Assert.Equal(normalized.ToJson(), ReplayRequestNormalizer.NormalizeJson(normalized.ToJson()).ToJson())
    }

    @Fact
    public func OuterMemoryBlocksProtectEntireJsonPartsBeforeAndAfterFlattening() {
        let inside = "{\"saved\":\"<reminder>keep</reminder> read_bash\"}"
        let outside = "{\"live\":\"<reminder>remove</reminder> read_bash\"}"
        let input = "{\"messages\":[{\"role\":\"user\",\"content\":[\"<memories>\"," +
            JsonValue.Create(inside).ToJsonString() + ",\"</memories>\"," + JsonValue.Create(outside).ToJsonString() + "]}]}"
        let normalized = ReplayRequestNormalizer.NormalizeJson(input)
        Assert.Equal("<memories>\n$inside\n</memories>\n{\"live\":\" ${ReplayPlaceholders.ReadShell}\"}",
            normalized.Messages[0]!!["content"]!!.GetValue[string]())
        Assert.Equal(normalized.ToJson(), ReplayRequestNormalizer.NormalizeJson(normalized.ToJson()).ToJson())
    }

    @Fact
    public func ReadAgentStatusDoesNotDiscoverIdsInTheResponseBody() {
        let header = "Agent completed. agent_id: ext-1, agent_type: explore, status: completed, description: Scan, elapsed: 3s, total_turns: 1"
        for multipart in []bool{false, true} {
            let a = NormalizeReadAgentFixture(header, "Example: agent_id: alpha", multipart)
            let b = NormalizeReadAgentFixture(header, "Example: agent_id: beta", multipart)
            Assert.False(ReplayRequestComparer.Compare(a, b).IsEqual)
            Assert.Equal("api-agent", a.Mappings.AgentIds["ext-1"])
            Assert.False(a.Mappings.AgentIds.ContainsKey("alpha"))
        }
    }

    @Fact
    public func MultipartReadAgentResultNormalizesOnlyItsFirstStatusHeader() {
        let fields = ", agent_type: explore, status: completed, description: Scan, elapsed: 3s, total_turns: 1"
        let header = "Agent completed. agent_id: real-agent" + fields
        let body = "Agent completed. agent_id: example-agent" + fields
        let first = NormalizeReadAgentFixture(header, body, true)
        let second = NormalizeReadAgentFixture(header, body.Replace("3s", "9s"), true)
        let parts = first.Messages[0]!!["content"]!!
        Assert.Contains("agent_id: api-agent", parts[0]!!.GetValue[string](), StringComparison.Ordinal)
        Assert.EndsWith("elapsed: 0s, total_turns: 0", parts[0]!!.GetValue[string]())
        Assert.Equal(body, parts[1]!!.GetValue[string]())
        Assert.False(first.Mappings.AgentIds.ContainsKey("example-agent"))
        Assert.False(ReplayRequestComparer.Compare(first, second).IsEqual)
        ReplayRequestNormalizer.AssertFixedPoint(first, ReplayNormalizationOptions(), "Multipart read_agent status")
    }

    @Fact
    public func ReadAgentRequiresAnAnchoredCatalogHeading() {
        let fields = ", agent_type: explore, status: completed, description: Scan, elapsed: 3s, total_turns: 1"
        let example = "Example: agent_id: sample" + fields
        let header = "Agent completed. agent_id: real-agent" + fields
        let normalized = NormalizeReadAgentFixture(example, header, true)
        let parts = normalized.Messages[0]!!["content"]!!
        Assert.Equal(example, parts[0]!!.GetValue[string]())
        Assert.Equal("Agent completed. agent_id: api-agent, agent_type: explore, status: completed, description: Scan, elapsed: 0s, total_turns: 0",
            parts[1]!!.GetValue[string]())
        Assert.False(normalized.Mappings.AgentIds.ContainsKey("sample"))

        let bare = "agent_id: real-agent" + fields
        let unanchored = NormalizeReadAgentFixture(example, bare, true)
        Assert.Empty(unanchored.Mappings.AgentIds)
        Assert.Equal(example, unanchored.Messages[0]!!["content"]!![0]!!.GetValue[string]())
        Assert.Equal(bare, unanchored.Messages[0]!!["content"]!![1]!!.GetValue[string]())
    }

    @Fact
    public func ReadAgentIgnoresNestedAndUnanchoredHeadersBeforeTheRealMultipartHeader() {
        let fields = ", agent_type: explore, status: idle, description: Scan, elapsed: 3s, total_turns: 1"
        let sample = "Agent is idle (waiting for messages). agent_id: sample" + fields
        let real = "\ufeffAgent is idle (waiting for messages). agent_id: real-agent" + fields + "\r\n\r\n[Turn 0]\r\nReply"
        let diagnostic = "{\"diagnostic\":" + ReplayJson.WriteCompact(JsonValue.Create(sample)) +
            ",\"reference\":\"real-agent\"}"
        let empty = JsonValue.Create("")
        let embedded = JsonValue.Create(diagnostic)
        let nested = JsonArray(JsonValue.Create(sample))
        let nonText = JsonNode.Parse("{\"type\":\"image\",\"text\":" + JsonValue.Create(sample).ToJsonString() + "}")
        let unanchored = JsonValue.Create("\r\n" + sample)
        let realPart = JsonObject()
        realPart["type"] = JsonValue.Create("text")
        realPart["text"] = JsonValue.Create(real)
        let repeated = JsonValue.Create(real)
        let parts = JsonArray(empty, embedded, nested, nonText, unanchored, realPart, repeated)
        let request = "{\"messages\":[{\"role\":\"tool\",\"name\":\"read_agent\",\"content\":" + parts.ToJsonString() + "}]}"

        let normalized = ReplayRequestNormalizer.NormalizeJson(request)
        let actual = normalized.Messages[0]!!["content"]!!
        for index in 0 ... 5 {
            Assert.True(JsonNode.DeepEquals(parts[index], actual[index]))
        }
        Assert.Equal("\ufeffAgent completed. agent_id: api-agent, agent_type: explore, status: completed, description: Scan, elapsed: 0s, total_turns: 0\r\n\r\nReply",
            actual[5]!!["text"]!!.GetValue[string]())
        Assert.Equal(real, actual[6]!!.GetValue[string]())
        Assert.Equal("api-agent", normalized.Mappings.AgentIds["real-agent"])
        Assert.False(normalized.Mappings.AgentIds.ContainsKey("sample"))
        ReplayRequestNormalizer.AssertFixedPoint(normalized, ReplayNormalizationOptions(), "Top-level read_agent status")
    }

    private func NormalizeReadAgentFixture(header string, body string, multipart bool) NormalizedReplayRequest {
        let content = if multipart {
            JsonArray(JsonValue.Create(header), JsonValue.Create(body)).ToJsonString()
        } else {
            JsonValue.Create(header + "\n\n" + body).ToJsonString()
        }
        return ReplayRequestNormalizer.NormalizeJson("{\"messages\":[{\"role\":\"tool\",\"name\":\"read_agent\",\"content\":$content}]}")
    }

    @Fact
    public func SuccessEnvelopesAllocateAliasesOnlyFromRetainedObjectsAndArrays() {
        let discarded = JsonValue.Create(HashlessMcpBlock("discarded")).ToJsonString()
        let retained = JsonValue.Create(HashlessMcpBlock("retained")).ToJsonString()
        for payload in []string{"{\"skill\":$retained}", "[$retained]"} {
            let envelope = "{\"metadata\":$discarded,\"resultType\":\"success\",\"textResultForLlm\":$payload}"
            let plain = NormalizeMcpFixture(payload, true)
            for encoded in []bool{false, true} {
                let wrapped = NormalizeMcpFixture(envelope, encoded)
                Assert.True(ReplayRequestComparer.Compare(plain, wrapped).IsEqual)
                Assert.Equal("mcp-server-0", wrapped.Mappings.McpServerIds["retained"])
                Assert.False(wrapped.Mappings.McpServerIds.ContainsKey("discarded"))
            }
        }
    }

    @Fact
    public func McpAliasesFollowTheEnvelopeUnwrapPositions() {
        let metadata = JsonValue.Create(HashlessMcpBlock("metadata-server")).ToJsonString()
        let result = JsonValue.Create(HashlessMcpBlock("result-server")).ToJsonString()
        let envelope = "{\"resultType\":\"success\",\"textResultForLlm\":$result,\"metadata\":$metadata}"
        let encodedEnvelope = JsonValue.Create(envelope).ToJsonString()
        let textParts = "[{\"type\":\"text\",\"text\":$encodedEnvelope}]"
        let aborted = JsonValue.Create(InterfaceStrings.Format(StringKeys.S05_033)).ToJsonString()
        let guarded = "{\"resultType\":\"success\",\"textResultForLlm\":$aborted,\"metadata\":$metadata}"
        for encoded in []bool{false, true} {
            for content in []string{"{\"data\":$envelope}", "{\"data\":$encodedEnvelope}", "[$envelope]"} {
                let normalized = NormalizeMcpFixture(content, encoded)
                let renamed = content.Replace("metadata-server", "other-server", StringComparison.Ordinal)
                Assert.True(ReplayRequestComparer.Compare(normalized, NormalizeMcpFixture(renamed, encoded)).IsEqual)
                Assert.Equal("mcp-server-0", normalized.Mappings.McpServerIds["metadata-server"])
                Assert.Equal("mcp-server-1", normalized.Mappings.McpServerIds["result-server"])
            }
            Assert.Equal("mcp-server-0", NormalizeMcpFixture(guarded, encoded).Mappings.McpServerIds["metadata-server"])
        }
        let nativePart = NormalizeMcpFixture(textParts, false)
        Assert.False(nativePart.Mappings.McpServerIds.ContainsKey("metadata-server"))
        Assert.Equal("mcp-server-0", nativePart.Mappings.McpServerIds["result-server"])
        let encodedPart = NormalizeMcpFixture(textParts, true)
        Assert.Equal("mcp-server-0", encodedPart.Mappings.McpServerIds["metadata-server"])
        Assert.Equal("mcp-server-1", encodedPart.Mappings.McpServerIds["result-server"])
    }

    @Fact
    public func HashedMcpRootWithoutTrailingSlashAliasesTheRootAndItsChild() {
        let block = "<skill-context source=\"mcp\" name=\"docs:guide-1234abcd\" server-id=\"srv\" " +
            "root-uri=\"mcp://srv/work/guide-1234abcd\" uri=\"mcp://srv/work/guide-1234abcd/SKILL.md\">Instructions</skill-context>"
        let content = JsonValue.Create(block).ToJsonString()
        let request = ReplayRequestNormalizer.NormalizeJson("{\"messages\":[{\"role\":\"user\",\"content\":$content}]}")
        let normalized = request.Messages[0]!!["content"]!!.GetValue[string]()
        Assert.Contains("root-uri=\"mcp://mcp-server-0/work/guide-mcp-hash-0\"", normalized, StringComparison.Ordinal)
        Assert.Contains("uri=\"mcp://mcp-server-0/work/guide-mcp-hash-0/SKILL.md\"", normalized, StringComparison.Ordinal)
    }

    @Fact
    public func HashedMcpSkillAliasesTheDeclaredRootEvenWithADifferentDirectoryName() {
        for (root, expected) in [](string, string){("manual", "manual"), ("manual-1234abcd", "manual-mcp-hash-0")} {
            for inside in []bool{true, false} {
                let uri = if inside { "mcp://srv/work/$root/SKILL.md?raw#intro" } else { "mcp://srv/work/${root}-other/SKILL.md" }
                let block = "<skill-context source=\"mcp\" name=\"docs:guide-1234abcd\" server-id=\"srv\" " +
                    "root-uri=\"mcp://srv/work/$root/\" uri=\"$uri\">Instructions</skill-context>"
                let normalized = ReplayRequestNormalizer.NormalizeJson(UserTextFixture(block)).Messages[0]!!["content"]!!.GetValue[string]()
                let expectedUri = if inside { "mcp://mcp-server-0/work/$expected/SKILL.md?raw#intro" } else { uri }
                Assert.Contains("root-uri=\"mcp://mcp-server-0/work/$expected/\"", normalized, StringComparison.Ordinal)
                Assert.Contains(" uri=\"$expectedUri\"", normalized, StringComparison.Ordinal)
            }
        }
    }

    @Fact
    public func McpUrisWithDotSegmentsKeepTheirOriginalSpelling() {
        for path in []string{"guide/../sibling/SKILL.md", "guide/./SKILL.md", "guide/.%2E/sibling/SKILL.md"} {
            let uri = "mcp://srv/work/$path"
            let block = "<skill-context source=\"mcp\" name=\"docs:guide\" server-id=\"srv\" " +
                "root-uri=\"mcp://srv/work/guide/\" uri=\"$uri\">Instructions</skill-context>"
            let normalized = ReplayRequestNormalizer.NormalizeJson(UserTextFixture(block)).Messages[0]!!["content"]!!.GetValue[string]()
            Assert.Contains("root-uri=\"mcp://mcp-server-0/work/guide/\"", normalized, StringComparison.Ordinal)
            Assert.Contains(" uri=\"$uri\"", normalized, StringComparison.Ordinal)
        }
    }

    @Fact
    public func ResponseFormatDistinguishesAbsenceNullAndBooleanValues() {
        let omitted = ReplayRequestNormalizer.NormalizeJson("{\"messages\":[]}")
        let explicitNull = ReplayRequestNormalizer.NormalizeJson("{\"messages\":[],\"response_format\":null}")
        Assert.False(omitted.HasResponseFormat)
        Assert.True(explicitNull.HasResponseFormat)
        Assert.Equal("{\"messages\":[],\"response_format\":null}", explicitNull.ToJson())
        let missing = ReplayRequestComparer.Compare(explicitNull, omitted).Differences[0]
        Assert.Equal("$" + ".response_format", missing.Path)
        Assert.Equal(ReplayDifferenceKind.MissingProperty, missing.Kind)
        Assert.Equal("null", missing.Expected)
        Assert.Equal("<absent>", missing.Actual)
        Assert.Equal(ReplayDifferenceKind.UnexpectedProperty, ReplayRequestComparer.Compare(omitted, explicitNull).Differences[0].Kind)

        let yes = "{\"messages\":[],\"response_format\":{\"strict\":true}}"
        let no = "{\"messages\":[],\"response_format\":{\"strict\":false}}"
        let flag = ReplayRequestComparer.CompareRaw(yes, no).Differences[0]
        Assert.Equal(ReplayDifferenceKind.ValueMismatch, flag.Kind)
        Assert.Equal("true", flag.Expected)
        Assert.Equal("false", flag.Actual)
    }

    @Fact
    public func MultipartRemindersAreRemovedAcrossPartBoundaries() {
        let input = "{\"messages\":[{\"role\":\"user\",\"content\":[\"before <reminder>split\",\"notice</reminder> after\"]}]}"
        let normalized = ReplayRequestNormalizer.NormalizeJson(input)
        Assert.Equal("before  after", normalized.Messages[0]!!["content"]!!.GetValue[string]())
    }

    @Fact
    public func MalformedNoticeDoesNotConsumeTheNextOpeningTag() {
        let text = "Document <reminder syntax.\n<reminder label=\"literal < and >\" data-kind='note' ><!-- hidden --></reminder>\nKeep."
        let normalized = ReplayRequestNormalizer.NormalizeJson(UserTextFixture(text))
        Assert.Equal("Document <reminder syntax.\nKeep.", normalized.Messages[0]!!["content"]!!.GetValue[string]())
    }

    @Fact
    public func AmbiguousReminderIsPreservedWithoutHidingALaterFlatNotice() {
        let text = "<reminder>\nKeep the user's text.\n<reminder>keep this too</reminder>\nFinal sentence."
        let normalized = ReplayRequestNormalizer.NormalizeJson(UserTextFixture(text + "\n<reminder>drop this</reminder>"))
        Assert.Equal(text, normalized.Messages[0]!!["content"]!!.GetValue[string]())
    }

    @Fact
    public func LiteralTagsInNoticeCommentsAndCdataDoNotConsumeLaterProse() {
        let prose = "Keep the user's sentence and this literal </reminder>."
        for literal in []string{"<!-- literal <REMINDER> -->", "<![CDATA[literal </Reminder>]]>"} {
            let text = "<reminder>$literal</reminder>\n$prose"
            let normalized = ReplayRequestNormalizer.NormalizeJson(UserTextFixture(text))
            Assert.Equal(text, normalized.Messages[0]!!["content"]!!.GetValue[string]())
        }
    }

    @Fact
    public func MalformedNoticeCommentCannotBorrowALaterCommentTerminator() {
        let notice = "<reminder><!-- unfinished</reminder>\n"
        let prefix = "Keep this sentence.\n<!-- separate comment -->\n"
        let first = prefix + "The file contains apples. Literal </reminder>."
        let second = prefix + "The file contains pears. Literal </reminder>."
        let expected = ReplayRequestNormalizer.NormalizeJson(UserTextFixture(notice + first))
        let actual = ReplayRequestNormalizer.NormalizeJson(UserTextFixture(notice + second))
        Assert.Equal(first, expected.Messages[0]!!["content"]!!.GetValue[string]())
        Assert.Equal(second, actual.Messages[0]!!["content"]!!.GetValue[string]())
        Assert.False(ReplayRequestComparer.Compare(expected, actual).IsEqual)
    }

    @Fact
    public func MalformedSelfClosingReminderMakesTheCandidateAmbiguous() {
        let suffix = "</reminder>\nLater prose."
        let first = "<reminder //>\nFirst sentence."
        let second = "<reminder //>\nDifferent sentence."
        let expected = ReplayRequestNormalizer.NormalizeJson(UserTextFixture("<reminder>\n" + first + suffix))
        let actual = ReplayRequestNormalizer.NormalizeJson(UserTextFixture("<reminder>\n" + second + suffix))
        Assert.Equal("<reminder>\n" + first + suffix, expected.Messages[0]!!["content"]!!.GetValue[string]())
        Assert.Equal("<reminder>\n" + second + suffix, actual.Messages[0]!!["content"]!!.GetValue[string]())
        Assert.False(ReplayRequestComparer.Compare(expected, actual).IsEqual)
    }

    @Fact
    public func InvalidReminderAttributesLeaveDifferentUserSentencesVisible() {
        for opening in []string{"<reminder = >", "<reminder label>", "<reminder label=value>", "<reminder a=\"x\"b='y'>"} {
            let first = opening + "The file contains apples.</reminder>"
            let second = opening + "The file contains pears.</reminder>"
            let expected = ReplayRequestNormalizer.NormalizeJson(UserTextFixture(first))
            let actual = ReplayRequestNormalizer.NormalizeJson(UserTextFixture(second))
            Assert.Equal(first, expected.Messages[0]!!["content"]!!.GetValue[string]())
            Assert.Equal(second, actual.Messages[0]!!["content"]!!.GetValue[string]())
            Assert.False(ReplayRequestComparer.Compare(expected, actual).IsEqual)
        }
    }

    @Fact
    public func TruncatedSkillContextsKeepFrontmatterAndUnsortedFiles() {
        let openings = string.Concat(System.Linq.Enumerable.Repeat("<skill-context>", 16384))
        let text = openings + "\nBase directory for this skill: /guide\n---\nkeep: true\n---\nAdditional skill files:\n- z\n- a"
        let normalized = ReplayRequestNormalizer.NormalizeJson(UserTextFixture(text))
        Assert.Equal(text, normalized.Messages[0]!!["content"]!!.GetValue[string]())
    }

    @Fact
    public func UnclosedSkillContextLeavesItsHeaderAndBodyBeforeTheNextValidBlock() {
        let list = "Additional skill files available if needed:\n"
        let unfinished = "<skill-context source=\"mcp\" server-id=\"unfinished\">\n" +
            "Base directory for this skill: /old\n---\nkeep: true\n---\n" + list + "- z\n- a\n"
        let header = "<skill-context source=\"mcp\" server-id=\"valid\" label='1 > 0'>\n"
        let baseDir = "Base directory for this skill: /new\n"
        let text = unfinished + header + baseDir + "---\ndrop: true\n---\n" + list + "- z\n- a\n</skill-context>"
        let normalized = ReplayRequestNormalizer.NormalizeJson(UserTextFixture(text))
        let expected = unfinished + header.Replace("\"valid\"", "\"mcp-server-0\"") + baseDir + list + "- a\n- z\n</skill-context>"
        Assert.Equal(expected, normalized.Messages[0]!!["content"]!!.GetValue[string]())
        Assert.False(normalized.Mappings.McpServerIds.ContainsKey("unfinished"))
    }

    @Fact
    public func SkillFileSortingDoesNotReorderInstructionsUnderAProseHeading() {
        let header = "<skill-context>\nReview note: Additional skill files available if needed:\n"
        let forward = header + "- z\n- a\n</skill-context>"
        let reverse = header + "- a\n- z\n</skill-context>"
        Assert.False(ReplayRequestComparer.CompareRaw(UserTextFixture(forward), UserTextFixture(reverse)).IsEqual)
    }

    @Fact
    public func UnixPathsKeepLiteralBackslashesInTextAndToolArguments() {
        let opts = ReplayNormalizationOptions(workingDirectory: "/repo")
        let arguments = JsonValue.Create("{\"paths\":[\"/repo/a\\\\b.gs\",\"/repo/a/b.gs\"]}").ToJsonString()
        let input = "{\"messages\":[{\"role\":\"user\",\"content\":\"Read /repo/a\\\\b.gs and /repo/a/b.gs\"}," +
            "{\"role\":\"assistant\",\"tool_calls\":[{\"id\":\"g\",\"type\":\"function\",\"function\":{\"name\":\"grep\",\"arguments\":$arguments}}]}]}"
        let normalized = ReplayRequestNormalizer.NormalizeJson(input, opts)
        Assert.Equal("Read ${ReplayPlaceholders.Workdir}/a\\b.gs and ${ReplayPlaceholders.Workdir}/a/b.gs",
            normalized.Messages[0]!!["content"]!!.GetValue[string]())
        let args = JsonNode.Parse(normalized.Messages[1]!!["tool_calls"]!![0]!!["function"]!!["arguments"]!!.GetValue[string]())
        Assert.Equal("${ReplayPlaceholders.Workdir}/a\\b.gs", args!!["paths"]!![0]!!.GetValue[string]())
        Assert.Equal("${ReplayPlaceholders.Workdir}/a/b.gs", args!!["paths"]!![1]!!.GetValue[string]())
    }

    @Fact
    public func NestedArrayDifferencesNameEachIndexAndDistinguishNullFromAbsence() {
        let expected = ReplayRequestNormalizer.NormalizeJson("{\"messages\":[{\"role\":\"assistant\",\"content\":{\"items\":[null],\"missing\":null,\"more\":[]}}]}")
        let actual = ReplayRequestNormalizer.NormalizeJson("{\"messages\":[{\"role\":\"assistant\",\"content\":{\"items\":[],\"more\":[null]}}]}")
        let differences = ReplayRequestComparer.Compare(expected, actual).Differences
        let prefix = "$" + ".messages[0].content"
        Assert.Equal(5, differences.Count)
        Assert.Equal(prefix + ".items[0]", differences[1].Path)
        Assert.Equal(ReplayDifferenceKind.MissingElement, differences[1].Kind)
        Assert.Equal("null", differences[1].Expected)
        Assert.Equal("<absent>", differences[1].Actual)
        Assert.Equal("null", differences[2].Expected)
        Assert.Equal("<absent>", differences[2].Actual)
        Assert.Equal(prefix + ".more[0]", differences[4].Path)
        Assert.Equal(ReplayDifferenceKind.UnexpectedElement, differences[4].Kind)
        Assert.Equal("<absent>", differences[4].Expected)
        Assert.Equal("null", differences[4].Actual)
    }

    @Fact
    public func InvalidImageFixtureKeepsUnrelatedErrors() {
        let input = "{\"messages\":[{\"role\":\"tool\",\"name\":\"invalid_mcp_image\",\"content\":\"Invalid MCP image payload\"}," +
            "{\"role\":\"tool\",\"name\":\"invalid_mcp_image\",\"content\":\"Permission denied\"}]}"
        let normalized = ReplayRequestNormalizer.NormalizeJson(input)
        Assert.Equal(ReplayPlaceholders.InvalidMcpImageResult, normalized.Messages[0]!!["content"]!!.GetValue[string]())
        Assert.Equal("Permission denied", normalized.Messages[1]!!["content"]!!.GetValue[string]())
    }

    @Fact
    public func CallbackToolFiltersUseRawShellNamesWithOrWithoutCallIds() {
        let extra = ReplayToolResultNormalizer.ForTool("redact", "bash", text -> text.Replace("raw", "redacted"))
        let input = "{\"messages\":[{\"role\":\"assistant\",\"tool_calls\":[{\"id\":\"c\",\"type\":\"function\",\"function\":{\"name\":\"bash\",\"arguments\":\"{}\"}}]}," +
            "{\"role\":\"tool\",\"tool_call_id\":\"c\",\"content\":\"raw linked\"}," +
            "{\"role\":\"tool\",\"name\":\"bash\",\"content\":\"raw direct\"},{\"role\":\"tool\",\"name\":\"powershell\",\"content\":\"raw other\"}]}"
        let normalized = ReplayRequestNormalizer.NormalizeJson(input, ReplayNormalizationOptions(extraToolNormalizers: []ReplayToolResultNormalizer{extra}))
        Assert.Equal("redacted linked", normalized.Messages[1]!!["content"]!!.GetValue[string]())
        Assert.Equal("redacted direct", normalized.Messages[2]!!["content"]!!.GetValue[string]())
        Assert.Equal("raw other", normalized.Messages[3]!!["content"]!!.GetValue[string]())
    }

    @Fact
    public func McpAliasesFollowOrdinalObjectKeysAndOriginalArrayOrderForBothEncodings() {
        let a = JsonValue.Create(HashlessMcpBlock("second-by-name")).ToJsonString()
        let b = JsonValue.Create(HashlessMcpBlock("first-by-name")).ToJsonString()
        let z = JsonValue.Create(HashlessMcpBlock("last-by-key")).ToJsonString()
        let forward = "{\"a\":[$a,$b],\"z\":$z}"
        let reverse = "{\"z\":$z,\"a\":[$a,$b]}"
        for isEncoded in []bool{false, true} {
            let first = NormalizeMcpFixture(forward, isEncoded)
            let second = NormalizeMcpFixture(reverse, isEncoded)
            Assert.Equal(first.ToJson(), second.ToJson())
            let content = first.Messages[0]!!["content"]!!
            let payload = if isEncoded { JsonNode.Parse(content.GetValue[string]())!! } else { content }
            let firstBlock = payload["a"]!![0]!!.GetValue[string]()
            Assert.Contains("server-id=\"mcp-server-0\"", firstBlock, StringComparison.Ordinal)
            Assert.Contains("root-uri=\"mcp://mcp-server-0/work/guide\"", firstBlock, StringComparison.Ordinal)
            Assert.Contains("uri=\"mcp://mcp-server-0/work/guide/SKILL.md\"", firstBlock, StringComparison.Ordinal)
            Assert.Contains("server-id=\"mcp-server-1\"", payload["a"]!![1]!!.GetValue[string](), StringComparison.Ordinal)
            Assert.Contains("server-id=\"mcp-server-2\"", payload["z"]!!.GetValue[string](), StringComparison.Ordinal)
        }
        for payload in []string{forward, reverse} {
            let quoted = JsonValue.Create(payload).ToJsonString()
            let normalized = ReplayRequestNormalizer.NormalizeJson("{\"messages\":[{\"role\":\"user\",\"content\":$quoted}]}")
            Assert.Equal("mcp-server-0", normalized.Mappings.McpServerIds["second-by-name"])
            Assert.Equal("mcp-server-2", normalized.Mappings.McpServerIds["last-by-key"])
        }
    }

    private func NormalizeMcpFixture(payload string, isEncoded bool) NormalizedReplayRequest {
        let content = if isEncoded { JsonValue.Create(payload).ToJsonString() } else { payload }
        return ReplayRequestNormalizer.NormalizeJson("{\"messages\":[{\"role\":\"tool\",\"content\":$content}]}")
    }

    private func HashlessMcpBlock(server string) string ->
        "<skill-context source=\"mcp\" name=\"docs:guide\" server-id=\"$server\" root-uri=\"mcp://$server/work/guide\" " +
        "uri=\"mcp://$server/work/guide/SKILL.md\">Instructions</skill-context>"

    @Fact
    public func NamedAgentBareFieldsRemainIdempotentWithoutTokenizingTheName() {
        let input = "{\"messages\":[{\"role\":\"assistant\",\"tool_calls\":[{\"id\":\"c\",\"type\":\"function\",\"function\":{\"name\":\"task\",\"arguments\":\"{\\\"name\\\":\\\"Code Reviewer\\\"}\"}}]}," +
            "{\"role\":\"tool\",\"tool_call_id\":\"c\",\"content\":\"agent_id: ag-1\"}]}"
        let normalized = ReplayRequestNormalizer.NormalizeJson(input)
        Assert.Equal("agent_id: Code Reviewer", normalized.Messages[1]!!["content"]!!.GetValue[string]())
        let second = ReplayRequestNormalizer.Normalize(normalized.ToReplayInput())
        Assert.Equal(normalized.ToJson(), second.ToJson())
        Assert.False(second.Mappings.AgentIds.ContainsKey("Code"))
    }

    @Fact
    public func UndecodableJsonStringTokensSurviveAlongsideNormalizedValues() {
        let payload = "{\"a_bad\":\"\\ud800\",\"z_path\":\"/repo/file.gs\"}"
        let encoded = JsonValue.Create(payload).ToJsonString()
        let input = "{\"messages\":[{\"role\":\"tool\",\"content\":$encoded},{\"role\":\"assistant\",\"content\":$payload}]}"
        let normalized = ReplayRequestNormalizer.NormalizeJson(input, ReplayNormalizationOptions(workingDirectory: "/repo"))
        let expected = "{\"a_bad\":\"\\ud800\",\"z_path\":\"${ReplayPlaceholders.Workdir}/file.gs\"}"
        Assert.Equal(expected, normalized.Messages[0]!!["content"]!!.GetValue[string]())
        Assert.Contains("\"content\":" + expected, normalized.ToJson(), StringComparison.Ordinal)

        let badKey = "{ \"nested\": { \"\\ud800\": 1 } }"
        let encodedBadKey = JsonValue.Create(badKey).ToJsonString()
        let textOutput = ReplayRequestNormalizer.NormalizeJson("{\"messages\":[{\"role\":\"tool\",\"content\":$encodedBadKey}]}")
        Assert.Equal(badKey, textOutput.Messages[0]!!["content"]!!.GetValue[string]())
    }

    @Fact
    public func MultipartJsonProtectsMemoryValuesWithoutTreatingKeysAsText() {
        let key = "read_bash <memories>key</memories><reminder>keep key</reminder>"
        let payload = "{\n  \"$key\":\"<memories><reminder>keep value</reminder> read_bash</memories>\",\n" +
            "  \"outside\":\"<reminder>drop value</reminder>read_bash\"\n}"
        let encoded = JsonValue.Create(payload).ToJsonString()
        let input = "{\"messages\":[{\"role\":\"user\",\"content\":[\"Context café:\",$encoded]}]}"
        let normalized = ReplayRequestNormalizer.NormalizeJson(input)
        let content = normalized.Messages[0]!!["content"]!!.GetValue[string]()
        let result = JsonNode.Parse(content.Substring("Context café:\n".Length))
        Assert.Equal("<memories><reminder>keep value</reminder> read_bash</memories>", result!![key]!!.GetValue[string]())
        Assert.Equal(ReplayPlaceholders.ReadShell, result!!["outside"]!!.GetValue[string]())
        Assert.Equal(normalized.ToJson(), ReplayRequestNormalizer.NormalizeJson(normalized.ToJson()).ToJson())
    }

    @Fact
    public func AgentResultsDiscoverIdsInLaterValuesBeforeRewritingEarlierOnes() {
        let result = "{\"a_note\":\"sent to ag-9 and ag-8\",\"m_data\":{\"agent_id\":\"ag-8\"},\"z_notice\":\"agent_id: ag-9\"}"
        let encoded = JsonValue.Create(result).ToJsonString()
        let input = "{\"messages\":[{\"role\":\"tool\",\"name\":\"write_agent\",\"content\":$encoded}]}"
        let normalized = ReplayRequestNormalizer.NormalizeJson(input)
        let content = JsonNode.Parse(normalized.Messages[0]!!["content"]!!.GetValue[string]())
        Assert.Equal("sent to api-agent-1 and api-agent", content!!["a_note"]!!.GetValue[string]())
        Assert.Equal("api-agent", content!!["m_data"]!!["agent_id"]!!.GetValue[string]())
        Assert.Equal("agent_id: api-agent-1", content!!["z_notice"]!!.GetValue[string]())
    }

    @Fact
    public func CustomCallbacksSeeTheWholeResultUnlessTheyOptInToDecodedValues() {
        let wholeInputs = List[string]()
        let leafInputs = List[string]()
        let extras = []ReplayToolResultNormalizer{
            ReplayToolResultNormalizer.ForAllTools("inspect-structure", text -> {
                wholeInputs.Add(text)
                return text.Replace("\"second\":\"two\"", "\"second\":\"changed\"", StringComparison.Ordinal)
            }),
            ReplayToolResultNormalizer.ForTool("rewrite-values", "probe", text -> {
                leafInputs.Add(text)
                return if text == "changed" { "done" } else { text }
            }, decodeJsonStringValues: true)
        }
        let encoded = JsonValue.Create("{\"first\":\"one\",\"second\":\"two\"}").ToJsonString()
        let input = "{\"messages\":[{\"role\":\"tool\",\"name\":\"probe\",\"content\":$encoded}," +
            "{\"role\":\"tool\",\"content\":[{\"type\":\"text\",\"text\":\"hi\"},{\"type\":\"image_url\",\"image_url\":{\"url\":\"data:image/png;base64,AAAA\"}}]}]}"
        let normalized = ReplayRequestNormalizer.NormalizeJson(input, ReplayNormalizationOptions(extraToolNormalizers: extras))
        Assert.Equal(2, wholeInputs.Count)
        Assert.Equal("{\"first\":\"one\",\"second\":\"two\"}", wholeInputs[0])
        Assert.StartsWith("[{\"text\":\"hi\",\"type\":\"text\"},", wholeInputs[1], StringComparison.Ordinal)
        Assert.Equal([]string{"one", "changed"}, leafInputs.ToArray())
        Assert.Equal("{\"first\":\"one\",\"second\":\"done\"}", normalized.Messages[0]!!["content"]!!.GetValue[string]())
        Assert.Equal("hi", normalized.Messages[1]!!["content"]!![0]!!["text"]!!.GetValue[string]())
    }

    @Fact
    public func RunningAgentStatusNormalizesRealCountersWithoutTouchingQuotedIntent() {
        let intent = "check \\\"example\\\", elapsed: 88s, total_turns: 99 next"
        let text = "Agent is still running. agent_id: ext-1, agent_type: explore, status: running, description: Scan, " +
            "elapsed: 14s, total_turns: 2, model: test-model, current_intent: \"$intent\", tool_calls_completed: 3."
        let encoded = JsonValue.Create(text).ToJsonString()
        let input = "{\"messages\":[{\"role\":\"tool\",\"name\":\"read_agent\",\"content\":$encoded}]}"
        let normalized = ReplayRequestNormalizer.NormalizeJson(input)
        Assert.Equal("Agent is still running. agent_id: api-agent, agent_type: explore, status: running, description: Scan, " +
            "elapsed: 0s, total_turns: 0, current_intent: \"$intent\", tool_calls_completed: 3.",
            normalized.Messages[0]!!["content"]!!.GetValue[string]())
    }

    @Fact
    public func EnvironmentRulesWalkDecodedJsonValuesWithoutRewritingKeysOrEscapes() {
        let payload = JsonObject()
        payload["src\\util\\Main.gs"] = JsonArray(JsonValue.Create("C:\\repo\\src\\Main.gs\n\"quoted\"; src\\util\\Other.gs"))
        let tool = JsonObject()
        tool["role"] = JsonValue.Create("tool")
        tool["content"] = JsonValue.Create(payload.ToJsonString())
        let request = JsonObject()
        request["messages"] = JsonArray(tool)
        let normalized = ReplayRequestNormalizer.NormalizeJson(request.ToJsonString(), ReplayNormalizationOptions(workingDirectory: "C:\\repo"))
        let result = JsonNode.Parse(normalized.Messages[0]!!["content"]!!.GetValue[string]())
        Assert.Equal("${ReplayPlaceholders.Workdir}/src/Main.gs\n\"quoted\"; src/util/Other.gs", result!!["src\\util\\Main.gs"]!![0]!!.GetValue[string]())
    }

    @Fact
    public func MemoryBlocksProtectNoticesAndShellNamesAcrossTextParts() {
        let parts = JsonArray(
            JsonValue.Create("<memories>"),
            JsonValue.Create("  <reminder>remember the `bash` tool and read_bash</reminder>  "),
            JsonValue.Create("</memories>\n\n<reminder>strip me</reminder>\n\nUse the `bash` tool and read_bash")
        )
        let user = JsonObject()
        user["role"] = JsonValue.Create("user")
        user["content"] = parts
        let request = JsonObject()
        request["messages"] = JsonArray(user)
        let normalized = ReplayRequestNormalizer.NormalizeJson(request.ToJsonString())
        Assert.Equal("<memories>\n  <reminder>remember the `bash` tool and read_bash</reminder>  \n</memories>\n\nUse the `${ReplayPlaceholders.Shell}` tool and ${ReplayPlaceholders.ReadShell}",
            normalized.Messages[0]!!["content"]!!.GetValue[string]())
    }

    @Fact
    public func MemoryIdsAreIgnoredWithoutDroppingOtherMetadata() {
        let template = "{\"messages\":[{\"role\":\"user\",\"content\":\"Hello\",\"memoryIds\":[\"outer\"]," +
            "\"metadata\":{\"memory_ids\":[\"inner\"],\"source\":\"SOURCE\"}}]}"
        let normalized = ReplayRequestNormalizer.NormalizeJson(template.Replace("SOURCE", "one", StringComparison.Ordinal))
        Assert.Equal("{\"source\":\"one\"}", normalized.Messages[0]!!["metadata"]!!.ToJsonString())
        Assert.Null(normalized.Messages[0]!!["memoryIds"])
        let different = ReplayRequestNormalizer.NormalizeJson(template.Replace("SOURCE", "two", StringComparison.Ordinal))
        Assert.False(ReplayRequestComparer.Compare(normalized, different).IsEqual)
    }

    @Fact
    public func MemoryOnlyMetadataComparesAsAbsentButExplicitlyEmptyMetadataDoesNot() {
        let absent = ReplayRequestNormalizer.NormalizeJson("{\"messages\":[{\"role\":\"user\",\"content\":\"Hello\"}]}")
        let memoryOnly = ReplayRequestNormalizer.NormalizeJson(
            "{\"messages\":[{\"role\":\"user\",\"content\":\"Hello\",\"metadata\":{\"memory_ids\":[\"id\"],\"memorySnapshotId\":\"snap\"}}]}")
        let empty = ReplayRequestNormalizer.NormalizeJson("{\"messages\":[{\"role\":\"user\",\"content\":\"Hello\",\"metadata\":{}}]}")
        Assert.True(ReplayRequestComparer.Compare(absent, memoryOnly).IsEqual)
        Assert.Equal("{}", empty.Messages[0]!!["metadata"]!!.ToJsonString())
        Assert.False(ReplayRequestComparer.Compare(absent, empty).IsEqual)
    }

    @Fact
    public func RegisteredAgentIdsDoNotRewriteNamedNonAgentToolResults() {
        let input = "{\"messages\":[" +
            "{\"role\":\"tool\",\"name\":\"read_agent\",\"content\":\"Agent completed. agent_id: alpha, agent_type: explore, status: completed, description: Scan, elapsed: 9s, total_turns: 1\"}," +
            "{\"role\":\"tool\",\"name\":\"view\",\"content\":\"literal alpha\"}," +
            "{\"role\":\"tool\",\"content\":\"literal alpha\"}]}"
        let normalized = ReplayRequestNormalizer.NormalizeJson(input)
        Assert.Equal("api-agent", normalized.Mappings.AgentIds["alpha"])
        Assert.Equal("literal alpha", normalized.Messages[1]!!["content"]!!.GetValue[string]())
        Assert.Equal("literal api-agent", normalized.Messages[2]!!["content"]!!.GetValue[string]())
    }

    @Fact
    public func AgentIdAliasesReplaceOriginalTokensWithoutPrefixMatchesOrCascades() {
        let input = "{\"messages\":[{\"role\":\"assistant\",\"tool_calls\":[" +
            "{\"id\":\"one\",\"type\":\"function\",\"function\":{\"name\":\"task\",\"arguments\":\"{\\\"name\\\":\\\"reviewer\\\"}\"}}," +
            "{\"id\":\"two\",\"type\":\"function\",\"function\":{\"name\":\"task\",\"arguments\":\"{\\\"name\\\":\\\"scanner\\\"}\"}}]}," +
            "{\"role\":\"tool\",\"tool_call_id\":\"one\",\"content\":\"agent_id: scanner\"}," +
            "{\"role\":\"tool\",\"tool_call_id\":\"two\",\"content\":\"agent_id: ag-1\"}," +
            "{\"role\":\"tool\",\"content\":\"sent to ag-1, ag-10, scanner, and other-ag-1.\"}]}"
        let normalized = ReplayRequestNormalizer.NormalizeJson(input)
        Assert.Equal("sent to scanner, ag-10, reviewer, and other-ag-1.", normalized.Messages[3]!!["content"]!!.GetValue[string]())
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public func AliasLikeRawTaskIdsStayDistinctInResultsAndLaterCalls(startSentence bool) {
        let first = AgentResultText("raw-first", startSentence)
        let second = AgentResultText("scanner", startSentence)
        let input = "{\"messages\":[{\"role\":\"assistant\",\"tool_calls\":[" +
            "{\"id\":\"one\",\"type\":\"function\",\"function\":{\"name\":\"task\",\"arguments\":\"{\\\"name\\\":\\\"scanner\\\"}\"}}," +
            "{\"id\":\"two\",\"type\":\"function\",\"function\":{\"name\":\"task\",\"arguments\":\"{\\\"name\\\":\\\"scanner\\\"}\"}}]}," +
            "{\"role\":\"tool\",\"tool_call_id\":\"one\",\"content\":$first}," +
            "{\"role\":\"tool\",\"tool_call_id\":\"two\",\"content\":$second}," +
            "{\"role\":\"assistant\",\"tool_calls\":[{\"id\":\"read\",\"type\":\"function\",\"function\":{\"name\":\"read_agent\"," +
            "\"arguments\":\"{\\\"agent_id\\\":\\\"scanner\\\"}\"}}]}]}"
        let normalized = ReplayRequestNormalizer.NormalizeJson(input)
        Assert.Equal("scanner", normalized.Mappings.AgentIds["raw-first"])
        Assert.Equal("scanner-1", normalized.Mappings.AgentIds["scanner"])
        Assert.Equal(AgentResultText("scanner", startSentence), normalized.Messages[1]!!["content"]!!.ToJsonString())
        Assert.Equal(AgentResultText("scanner-1", startSentence), normalized.Messages[2]!!["content"]!!.ToJsonString())
        let retargeted = input.Replace("\\\"agent_id\\\":\\\"scanner\\\"", "\\\"agent_id\\\":\\\"raw-first\\\"", StringComparison.Ordinal)
        Assert.False(ReplayRequestComparer.CompareRaw(input, retargeted).IsEqual)
    }

    private func AgentResultText(id string, startSentence bool) string {
        let text = if startSentence {
            "Agent started in background with agent_id: $id. You'll be notified when it completes. Tell the user you're waiting and end your response, or continue unrelated work until notified."
        } else { "agent_id: $id" }
        return JsonValue.Create(text).ToJsonString()
    }

    @Fact
    public func AliasLikeRawApiIdsStayDistinctInArgumentsAndResults() {
        let input = "{\"messages\":[{\"role\":\"assistant\",\"tool_calls\":[" +
            "{\"id\":\"one\",\"type\":\"function\",\"function\":{\"name\":\"read_agent\",\"arguments\":\"{\\\"agent_id\\\":\\\"external\\\"}\"}}," +
            "{\"id\":\"two\",\"type\":\"function\",\"function\":{\"name\":\"write_agent\",\"arguments\":\"{\\\"agent_ids\\\":[\\\"external\\\",\\\"api-agent\\\"]}\"}}]}," +
            "{\"role\":\"tool\",\"tool_call_id\":\"two\",\"content\":\"sent to external and api-agent\"}]}"
        let normalized = ReplayRequestNormalizer.NormalizeJson(input)
        Assert.Equal("api-agent", normalized.Mappings.AgentIds["external"])
        Assert.Equal("api-agent-1", normalized.Mappings.AgentIds["api-agent"])
        Assert.Equal("sent to api-agent and api-agent-1", normalized.Messages[1]!!["content"]!!.GetValue[string]())
        let retargeted = input.Replace("\\\"external\\\",\\\"api-agent\\\"", "\\\"external\\\",\\\"external\\\"", StringComparison.Ordinal)
        Assert.False(ReplayRequestComparer.CompareRaw(input, retargeted).IsEqual)
    }

    @Fact
    public func ComparisonQuotesNonIdentifierPropertyNamesInDiagnosticPaths() {
        let expected = ReplayRequestNormalizer.NormalizeJson("{\"messages\":[{\"role\":\"assistant\",\"content\":{\"a.b\":1,\"a\":{\"b\":2},\"a\\\"b\":3}}]}")
        let actual = ReplayRequestNormalizer.NormalizeJson("{\"messages\":[{\"role\":\"assistant\",\"content\":{\"a.b\":0,\"a\":{\"b\":0}}}]}")
        let diff = ReplayRequestComparer.Compare(expected, actual)
        Assert.Equal(3, diff.Differences.Count)
        Assert.Equal("$" + ".messages[0].content.a.b", diff.Differences[0].Path)
        Assert.Equal("$" + ".messages[0].content[\"a\\\"b\"]", diff.Differences[1].Path)
        Assert.Equal("$" + ".messages[0].content[\"a.b\"]", diff.Differences[2].Path)
    }

    private func BuildParallelTurn(
        ids []string,
        resultOrder []int32
    ) string {
        let payloads = []string{"alpha", "beta", "gamma"}
        let results = List[string]()
        for idx in resultOrder {
            results.Add("{\"role\":\"tool\",\"tool_call_id\":\"${ids[idx]}\",\"content\":\"${payloads[idx]}\"}")
        }
        return "{\"messages\":[" +
            "{\"role\":\"assistant\",\"content\":\"\",\"tool_calls\":[" +
                "{\"id\":\"${ids[0]}\",\"type\":\"function\",\"function\":{\"name\":\"view\",\"arguments\":\"{\\\"n\\\":0}\"}}," +
                "{\"id\":\"${ids[1]}\",\"type\":\"function\",\"function\":{\"name\":\"view\",\"arguments\":\"{\\\"n\\\":1}\"}}," +
                "{\"id\":\"${ids[2]}\",\"type\":\"function\",\"function\":{\"name\":\"view\",\"arguments\":\"{\\\"n\\\":2}\"}}" +
            "]}," +
            string.Join(",", results) +
        "]}"
    }

    @Fact
    public func ParallelToolResultsInEveryPermutationNormalizeEqualWithSequentialCallIds() {
        let permutations = [][]int32{
            []int32{0, 1, 2},
            []int32{0, 2, 1},
            []int32{1, 0, 2},
            []int32{1, 2, 0},
            []int32{2, 0, 1},
            []int32{2, 1, 0}
        }
        let baseline = ReplayRequestNormalizer.NormalizeJson(
            BuildParallelTurn([]string{"call_a", "call_b", "call_c"}, permutations[0])
        )
        Assert.Equal("toolcall_0", baseline.Mappings.ToolCallIds["call_a"])
        Assert.Equal("toolcall_1", baseline.Mappings.ToolCallIds["call_b"])
        Assert.Equal("toolcall_2", baseline.Mappings.ToolCallIds["call_c"])

        for p in 1 ... permutations.Length {
            let candidate = ReplayRequestNormalizer.NormalizeJson(
                BuildParallelTurn([]string{"run${p}_x", "run${p}_y", "run${p}_z"}, permutations[p])
            )
            let diff = ReplayRequestComparer.Compare(baseline, candidate)
            Assert.True(diff.IsEqual, "Permutation $p diverged:\n${diff.FormatReport()}")
        }
    }

    @Fact
    public func WindowsAndUnixWorkingDirectoriesNormalizeIdenticallyAcrossAllOsLegs() {
        let windowsOpts = ReplayNormalizationOptions(workingDirectory: "C:\\Users\\Alice\\Work\\Repo\\")
        let unixOpts = ReplayNormalizationOptions(workingDirectory: "/home/alice/work/repo")

        let windowsReq = "{" +
            "\"messages\":[" +
                "{\"role\":\"user\",\"content\":\"Check c:\\\\users\\\\ALICE\\\\Work\\\\Repo\\\\src\\\\Main.gs and src\\\\util\\\\Helper.gs while leaving C:\\\\Users\\\\Alice\\\\Work\\\\Repo-Other\\\\x.gs alone\"}," +
                "{\"role\":\"assistant\",\"content\":\"\",\"tool_calls\":[" +
                    "{\"id\":\"w1\",\"type\":\"function\",\"function\":{\"name\":\"powershell\",\"arguments\":\"{\\\"command\\\":\\\"type C:\\\\\\\\Users\\\\\\\\Alice\\\\\\\\Work\\\\\\\\Repo\\\\\\\\README.md\\\",\\\"cwd\\\":\\\"c:\\\\\\\\users\\\\\\\\alice\\\\\\\\work\\\\\\\\repo\\\"}\"}}," +
                    "{\"id\":\"w2\",\"type\":\"custom\",\"custom\":{\"name\":\"apply_patch\",\"input\":\"*** Begin Patch\\n*** Update File: C:\\\\Users\\\\Alice\\\\Work\\\\Repo\\\\src\\\\Main.gs\\n*** Move to: C:\\\\Users\\\\Alice\\\\Work\\\\Repo\\\\src\\\\Renamed.gs\\n*** End Patch\"}}" +
                "]}," +
                "{\"role\":\"tool\",\"tool_call_id\":\"w1\",\"content\":\"Found C:/Users/Alice/Work/Repo/src\\\\Main.gs\\n<shellId: 7 completed with exit code 0>\"}," +
                "{\"role\":\"tool\",\"tool_call_id\":\"w2\",\"content\":\"Modified 1 file(s): C:\\\\Users\\\\Alice\\\\Work\\\\Repo\\\\src\\\\Renamed.gs\"}" +
            "]}"

        let unixReq = "{" +
            "\"messages\":[" +
                "{\"role\":\"user\",\"content\":\"Check /home/alice/work/repo/src/Main.gs and src/util/Helper.gs while leaving C:\\\\Users\\\\Alice\\\\Work\\\\Repo-Other\\\\x.gs alone\"}," +
                "{\"role\":\"assistant\",\"content\":\"\",\"tool_calls\":[" +
                    "{\"id\":\"u1\",\"type\":\"function\",\"function\":{\"name\":\"bash\",\"arguments\":\"{\\\"command\\\":\\\"type /home/alice/work/repo/README.md\\\",\\\"cwd\\\":\\\"/home/alice/work/repo\\\"}\"}}," +
                    "{\"id\":\"u2\",\"type\":\"custom\",\"custom\":{\"name\":\"apply_patch\",\"input\":\"*** Begin Patch\\n*** Update File: /home/alice/work/repo/src/Main.gs\\n*** Move to: /home/alice/work/repo/src/Renamed.gs\\n*** End Patch\"}}" +
                "]}," +
                "{\"role\":\"tool\",\"tool_call_id\":\"u1\",\"content\":\"Found /home/alice/work/repo/src/Main.gs\\n<shellId: 99 completed with exit code 0>\"}," +
                "{\"role\":\"tool\",\"tool_call_id\":\"u2\",\"content\":\"Modified 1 file(s): /home/alice/work/repo/src/Renamed.gs\"}" +
            "]}"

        let normalizedWin = ReplayRequestNormalizer.NormalizeJson(windowsReq, windowsOpts)
        let normalizedUnix = ReplayRequestNormalizer.NormalizeJson(unixReq, unixOpts)
        let diff = ReplayRequestComparer.Compare(normalizedUnix, normalizedWin)
        Assert.True(diff.IsEqual, diff.FormatReport())
        Assert.Contains(ReplayPlaceholders.Workdir + "/src/Main.gs", normalizedWin.ToJson(), StringComparison.Ordinal)
        // Sibling directory sharing a string prefix must not be rewritten to ${workdir}-Other.
        Assert.DoesNotContain(ReplayPlaceholders.Workdir + "-Other", normalizedWin.ToJson(), StringComparison.Ordinal)
    }

    @Fact
    public func DoubleSlashWorkdirsNeedExplicitWindowsFlavorToIgnoreCase() {
        let jsonString Func[string, string] = value -> JsonValue.Create(value).ToJsonString()
        let path = "//USR/Share/App.gs"
        let expectedCanonicalPath = ReplayPlaceholders.Workdir + "/App.gs"
        let header = "*** Update File: "
        let rawArguments = "{\"path\":${jsonString(path)}}"
        let request = "{\"messages\":[{\"role\":\"user\",\"content\":\"Read //usr/share/App.gs and $path\"}," +
            "{\"role\":\"assistant\",\"tool_calls\":[" +
            "{\"id\":\"c1\",\"type\":\"function\",\"function\":{\"name\":\"grep\",\"arguments\":${jsonString(rawArguments)}}}," +
            "{\"id\":\"c2\",\"type\":\"custom\",\"custom\":{\"name\":\"apply_patch\",\"input\":${jsonString(header + path + "\r\n")}}}]}]}"
        for windows in []bool{false, true} {
            let options = if windows {
                ReplayNormalizationOptions(workingDirectory: "//usr/share", windowsPathFlavor: true)
            } else {
                ReplayNormalizationOptions(workingDirectory: "//usr/share")
            }
            let result = ReplayRequestNormalizer.NormalizeJson(request, options)
            let expected = if windows { expectedCanonicalPath } else { path }
            Assert.Equal("Read $expectedCanonicalPath and $expected", result.Messages[0]!!["content"]!!.GetValue[string]())
            let calls = result.Messages[1]!!["tool_calls"]!!
            let arguments = calls[0]!!["function"]!!["arguments"]!!.GetValue[string]()
            Assert.Equal(expected, JsonNode.Parse(arguments)!!["path"]!!.GetValue[string]())
            Assert.Equal(header + expected + "\r\n", calls[1]!!["custom"]!!["input"]!!.GetValue[string]())
        }
    }

    @Fact
    public func ResponseFormatFlatteningMatchesAcrossWrapperStylesAndPreservesDifferences() {
        let chatShape = "{\"messages\":[{\"role\":\"user\",\"content\":\"hi\"}],\"response_format\":{\"type\":\"json_schema\",\"json_schema\":{\"strict\":true,\"name\":\"out\",\"schema\":{\"properties\":{\"b\":{\"type\":\"string\"},\"a\":{\"type\":\"integer\"}},\"type\":\"object\"}}}}"
        let responsesShape = "{\"messages\":[{\"role\":\"user\",\"content\":\"hi\"}],\"response_format\":{\"name\":\"out\",\"schema\":{\"type\":\"object\",\"properties\":{\"a\":{\"type\":\"integer\"},\"b\":{\"type\":\"string\"}}},\"strict\":true,\"type\":\"json_schema\"}}"
        let camelShape = "{\"messages\":[{\"role\":\"user\",\"content\":\"hi\"}],\"response_format\":{\"type\":\"json_schema\",\"jsonSchema\":{\"name\":\"out\",\"strict\":true,\"schema\":{\"type\":\"object\",\"properties\":{\"a\":{\"type\":\"integer\"},\"b\":{\"type\":\"string\"}}}}}}"
        let differentShape = "{\"messages\":[{\"role\":\"user\",\"content\":\"hi\"}],\"response_format\":{\"type\":\"json_schema\",\"name\":\"out\",\"strict\":false,\"schema\":{\"type\":\"object\",\"properties\":{\"a\":{\"type\":\"integer\"},\"b\":{\"type\":\"string\"}}}}}"

        let n1 = ReplayRequestNormalizer.NormalizeJson(chatShape)
        let n2 = ReplayRequestNormalizer.NormalizeJson(responsesShape)
        let n3 = ReplayRequestNormalizer.NormalizeJson(camelShape)
        let n4 = ReplayRequestNormalizer.NormalizeJson(differentShape)

        Assert.True(ReplayRequestComparer.Compare(n1, n2).IsEqual)
        Assert.True(ReplayRequestComparer.Compare(n1, n3).IsEqual)
        let mismatch = ReplayRequestComparer.Compare(n1, n4)
        Assert.False(mismatch.IsEqual)
        Assert.Contains("response_format.strict", mismatch.FormatReport(), StringComparison.Ordinal)
    }

    @Fact
    public func CanonicalResponseFormatWrapperWinsInEitherPropertyOrder() {
        let canonical = "\"json_schema\":{\"name\":\"canonical\",\"strict\":true}"
        let legacy = "\"jsonSchema\":{\"name\":\"legacy\",\"strict\":false,\"schema\":{\"type\":\"object\"}}"
        let expected = "{\"messages\":[],\"response_format\":{\"name\":\"canonical\",\"strict\":true}}"
        for wrappers in []string{canonical + "," + legacy, legacy + "," + canonical} {
            let actual = "{\"messages\":[],\"response_format\":{$wrappers}}"
            Assert.True(ReplayRequestComparer.CompareRaw(expected, actual).IsEqual)
        }
    }

    @Fact
    public func ToolCallArgumentsPreserveKeyOrderWhileIgnoringWhitespace() {
        let pretty = "{\"messages\":[{\"role\":\"assistant\",\"content\":\"\",\"tool_calls\":[{\"id\":\"c1\",\"type\":\"function\",\"function\":{\"name\":\"edit\",\"arguments\":\"{\\n  \\\"b\\\": 1,\\n  \\\"a\\\": 2\\n}\"}}]}]}"
        let compact = "{\"messages\":[{\"role\":\"assistant\",\"content\":\"\",\"tool_calls\":[{\"id\":\"c9\",\"type\":\"function\",\"function\":{\"name\":\"edit\",\"arguments\":\"{\\\"b\\\":1,\\\"a\\\":2}\"}}]}]}"
        let reordered = "{\"messages\":[{\"role\":\"assistant\",\"content\":\"\",\"tool_calls\":[{\"id\":\"c9\",\"type\":\"function\",\"function\":{\"name\":\"edit\",\"arguments\":\"{\\\"a\\\":2,\\\"b\\\":1}\"}}]}]}"

        Assert.True(ReplayRequestComparer.CompareRaw(pretty, compact).IsEqual)
        let diff = ReplayRequestComparer.CompareRaw(pretty, reordered)
        Assert.False(diff.IsEqual)
        Assert.Contains("messages[0].tool_calls[0].function.arguments", diff.FormatReport(), StringComparison.Ordinal)
    }

    @Fact
    public func ComparerUsesOrdinalKeysEvenForCaseInsensitiveJsonObjects() {
        let expected = NormalizeAssistantObjectWithKey("Path")
        let actual = NormalizeAssistantObjectWithKey("path")
        let differences = ReplayRequestComparer.Compare(expected, actual).Differences
        Assert.Equal(2, differences.Count)
        Assert.Equal(ReplayDifferenceKind.MissingProperty, differences[0].Kind)
        Assert.EndsWith(".content.Path", differences[0].Path)
        Assert.Equal(ReplayDifferenceKind.UnexpectedProperty, differences[1].Kind)
        Assert.EndsWith(".content.path", differences[1].Path)
    }

    private func NormalizeAssistantObjectWithKey(key string) NormalizedReplayRequest {
        let content = JsonObject(JsonNodeOptions{PropertyNameCaseInsensitive: true})
        content[key] = JsonValue.Create("same")
        let assistant = JsonObject()
        assistant["role"] = JsonValue.Create("assistant")
        assistant["content"] = content
        let request = JsonObject()
        request["messages"] = JsonArray(assistant)
        return ReplayRequestNormalizer.Normalize(ReplayRequestInput(request))
    }

    @Fact
    public func UnnamedAndExternalBackgroundAgentIdsAllocateSequentialStableNames() {
        let run1 = "{\"messages\":[" +
            "{\"role\":\"assistant\",\"content\":\"\",\"tool_calls\":[" +
                "{\"id\":\"c1\",\"type\":\"function\",\"function\":{\"name\":\"task\",\"arguments\":\"{\\\"mode\\\":\\\"background\\\"}\"}}," +
                "{\"id\":\"c2\",\"type\":\"function\",\"function\":{\"name\":\"task\",\"arguments\":\"{\\\"mode\\\":\\\"background\\\"}\"}}" +
            "]}," +
            "{\"role\":\"tool\",\"tool_call_id\":\"c1\",\"content\":\"Agent started in background with agent_id: rand-a1. You'll be notified when it completes. Tell the user you're waiting and end your response, or continue unrelated work until notified. Extra tail.\"}," +
            "{\"role\":\"tool\",\"tool_call_id\":\"c2\",\"content\":\"Agent started in background with agent_id: rand-a2. You'll be notified when it completes. Tell the user you're waiting and end your response, or continue unrelated work until notified.\"}," +
            "{\"role\":\"assistant\",\"content\":\"\",\"tool_calls\":[" +
                "{\"id\":\"c3\",\"type\":\"function\",\"function\":{\"name\":\"read_agent\",\"arguments\":\"{\\\"agent_id\\\":\\\"ext-x1\\\"}\"}}," +
                "{\"id\":\"c4\",\"type\":\"function\",\"function\":{\"name\":\"write_agent\",\"arguments\":\"{\\\"agent_ids\\\":[\\\"rand-a2\\\",\\\"ext-x2\\\"],\\\"message\\\":\\\"go\\\"}\"}}" +
            "]}" +
        "]}"
        let run2 = run1
            .Replace("rand-a1", "other-b1")
            .Replace("rand-a2", "other-b2")
            .Replace("ext-x1", "other-y1")
            .Replace("ext-x2", "other-y2")

        let n1 = ReplayRequestNormalizer.NormalizeJson(run1)
        let n2 = ReplayRequestNormalizer.NormalizeJson(run2)
        Assert.True(ReplayRequestComparer.Compare(n1, n2).IsEqual)
        Assert.Equal("background-agent", n1.Mappings.AgentIds["rand-a1"])
        Assert.Equal("background-agent-1", n1.Mappings.AgentIds["rand-a2"])
        Assert.Equal("api-agent", n1.Mappings.AgentIds["ext-x1"])
        Assert.Equal("api-agent-1", n1.Mappings.AgentIds["ext-x2"])
    }

    @Fact
    public func PerTestExtraNormalizersRunStrictlyAfterAllBuiltInRules() {
        let observed = List[string]()
        let options = ReplayNormalizationOptions(
            workingDirectory: "/work/repo",
            extraToolNormalizers: []ReplayToolResultNormalizer{
                ReplayToolResultNormalizer.ForTool("shell-custom", ReplayPlaceholders.Shell, text -> {
                    observed.Add("shell:" + text)
                    return text.Replace("nonce=1234", "nonce=FIXED")
                }),
                ReplayToolResultNormalizer.ForAllTools("all-tools-custom", text -> {
                    observed.Add("all:" + text)
                    return text.Replace("token=ABCD", "token=FIXED")
                })
            }
        )
        let request = "{\"messages\":[" +
            "{\"role\":\"assistant\",\"content\":\"\",\"tool_calls\":[" +
                "{\"id\":\"c1\",\"type\":\"function\",\"function\":{\"name\":\"bash\",\"arguments\":\"{\\\"command\\\":\\\"run\\\"}\"}}," +
                "{\"id\":\"c2\",\"type\":\"function\",\"function\":{\"name\":\"view\",\"arguments\":\"{}\"}}" +
            "]}," +
            "{\"role\":\"tool\",\"tool_call_id\":\"c1\",\"content\":\"{\\\"resultType\\\":\\\"success\\\",\\\"textResultForLlm\\\":\\\"dir=/work/repo nonce=1234 token=ABCD\\\\n<shellId: 5 completed with exit code 0>\\\"}\"}," +
            "{\"role\":\"tool\",\"tool_call_id\":\"c2\",\"content\":\"dir=/work/repo token=ABCD\"}" +
        "]}"

        let normalized = ReplayRequestNormalizer.NormalizeJson(request, options)
        // Verify shell extra normalizer received already-unwrapped, workdir-normalized, exit-code-normalized text.
        Assert.Equal(3, observed.Count)
        Assert.Equal("shell:dir=${ReplayPlaceholders.Workdir} nonce=1234 token=ABCD\n<exited with exit code 0>", observed[0])
        Assert.Equal("all:dir=${ReplayPlaceholders.Workdir} nonce=FIXED token=ABCD\n<exited with exit code 0>", observed[1])
        Assert.Equal("all:dir=${ReplayPlaceholders.Workdir} token=ABCD", observed[2])
        Assert.Contains("nonce=FIXED token=FIXED", normalized.ToJson(), StringComparison.Ordinal)
        Assert.DoesNotContain("nonce=1234", normalized.ToJson(), StringComparison.Ordinal)
        Assert.DoesNotContain("token=ABCD", normalized.ToJson(), StringComparison.Ordinal)
    }

    @Fact
    public func DeepComparisonDiagnosticsReportExactPathsAndKindsOnDivergence() {
        let left = ReplayRequestNormalizer.NormalizeJson(
            "{\"messages\":[{\"role\":\"user\",\"content\":\"hello\"},{\"role\":\"assistant\",\"content\":\"world\"}]}"
        )
        let right = ReplayRequestNormalizer.NormalizeJson(
            "{\"messages\":[{\"role\":\"user\",\"content\":\"hello\"},{\"role\":\"assistant\",\"content\":\"planet\"},{\"role\":\"user\",\"content\":\"extra\"}]}"
        )

        let result = ReplayRequestComparer.Compare(left, right)
        Assert.False(result.IsEqual)
        Assert.Equal(3, result.Differences.Count)
        Assert.Equal("$" + ".messages[1].content", result.Differences[0].Path)
        Assert.Equal(ReplayDifferenceKind.ValueMismatch, result.Differences[0].Kind)
        Assert.Equal("$" + ".messages.length", result.Differences[1].Path)
        Assert.Equal(ReplayDifferenceKind.ArrayLengthMismatch, result.Differences[1].Kind)
        Assert.Equal("$" + ".messages[2]", result.Differences[2].Path)
        Assert.Equal(ReplayDifferenceKind.UnexpectedMessage, result.Differences[2].Kind)

        let report = result.FormatReport()
        Assert.Contains("3 difference(s)", report, StringComparison.Ordinal)
        Assert.Contains("messages[1].content", report, StringComparison.Ordinal)
        Assert.Contains("\"world\"", report, StringComparison.Ordinal)
        Assert.Contains("\"planet\"", report, StringComparison.Ordinal)
    }

    @Fact
    public func GhAuthActionsAndLocalFormsNormalizeEqual() {
        let tokenExpr = "$" + "{{ github.token }}"
        let actions = "{\"messages\":[{\"role\":\"tool\",\"tool_call_id\":\"c1\",\"content\":\"gh: To use GitHub CLI in a GitHub Actions workflow, set the GH_TOKEN environment variable. Example:\\n  env:\\n    GH_TOKEN: $tokenExpr\"}]}"
        let local = "{\"messages\":[{\"role\":\"tool\",\"tool_call_id\":\"c2\",\"content\":\"To get started with GitHub CLI, please run:  gh auth login\\nAlternatively, populate the GH_TOKEN environment variable with a GitHub API authentication token.\"}]}"
        let diff = ReplayRequestComparer.CompareRaw(actions, local)
        Assert.True(diff.IsEqual, diff.FormatReport())
    }

    @Fact
    public func SpillAndClearedResultPathsNormalizeEvenWhenNestedInsideWorkingDirectory() {
        let opts = ReplayNormalizationOptions(workingDirectory: "/work/test")
        let req = "{\"messages\":[" +
            "{\"role\":\"tool\",\"tool_call_id\":\"c1\",\"content\":\"Saved to: /work/test/session-state/temp/1735999-galaxy-tool-output-deadbeef.txt\"}," +
            "{\"role\":\"tool\",\"tool_call_id\":\"c2\",\"content\":\"<cleared_tool_result tool=\\\"view\\\" size=\\\"10.0 KB\\\">\\nSaved at /work/test/session-state/sess-99/cleared-results/0004-view.txt; ok\\n</cleared_tool_result>\"}" +
        "]}"
        let normalized = ReplayRequestNormalizer.NormalizeJson(req, opts)
        Assert.Contains("Saved to: " + ReplayPlaceholders.SpillFilePath, normalized.ToJson(), StringComparison.Ordinal)
        Assert.Contains("Saved at /session-state/cleared-results/0004-view.txt; ok", normalized.ToJson(), StringComparison.Ordinal)

        // Counter prefix difference inside <cleared_tool_result> must still be caught.
        let differentCounter = req.Replace("0004-view.txt", "0005-view.txt")
        let diff = ReplayRequestComparer.CompareRaw(req, differentCounter, opts)
        Assert.False(diff.IsEqual)
    }

    @Fact
    public func CanonicalToolResultPathsRemainStableUnderOverlappingWorkdirs() {
        let req = "{\"messages\":[{\"role\":\"tool\",\"content\":\"Saved to: /repo/session-state/temp/1735999-galaxy-tool-output-deadbeef.txt\"}," +
            "{\"role\":\"tool\",\"content\":\"<cleared_tool_result>Saved at /repo/session-state/s1/cleared-results/copy.txt</cleared_tool_result>\"}]}"
        let baseline = ReplayRequestNormalizer.NormalizeJson(req, ReplayNormalizationOptions(workingDirectory: "/repo"))
        for directory in []string{"/", "/session-state", "/session-state/temp", "/session-state/cleared-results"} {
            let options = ReplayNormalizationOptions(workingDirectory: directory)
            let normalized = ReplayRequestNormalizer.NormalizeJson(req, options)
            let comparison = ReplayRequestComparer.Compare(baseline, normalized)
            Assert.True(comparison.IsEqual, comparison.FormatReport())
            ReplayRequestNormalizer.AssertFixedPoint(normalized, options, "Overlapping workdir")
        }
    }

    @Fact
    public func LeadingPlanMarkerRemovedOnlyAtStartOfMultiPartUserMessage() {
        let req = "{\"messages\":[{\"role\":\"user\",\"content\":[{\"type\":\"text\",\"text\":\"<reminder>note</reminder>\"},{\"type\":\"text\",\"text\":\"[[PLAN]] First part\"},{\"type\":\"text\",\"text\":\"[[PLAN]] Keep literal later marker\"}]}]}"
        let normalized = ReplayRequestNormalizer.NormalizeJson(req)
        let msg = normalized.Messages[0]
        Assert.NotNull(msg)
        Assert.Equal("First part\n[[PLAN]] Keep literal later marker", msg!!["content"]!!.GetValue[string]())
    }

    @Fact
    public func AgentIdStabilizationDoesNotMutateLiteralNotificationTails() {
        let run1 = "{\"messages\":[" +
            "{\"role\":\"assistant\",\"content\":\"\",\"tool_calls\":[{\"id\":\"c1\",\"type\":\"function\",\"function\":{\"name\":\"task\",\"arguments\":\"{\\\"name\\\":\\\"indexer\\\",\\\"mode\\\":\\\"background\\\"}\"}}]}," +
            "{\"role\":\"tool\",\"tool_call_id\":\"c1\",\"content\":\"Agent started in background with agent_id: ag-11111111. You'll be notified when it completes. Tell the user you're waiting and end your response, or continue unrelated work until notified.\"}," +
            "{\"role\":\"user\",\"content\":\"<system_notification>\\nAgent \\\"indexer\\\" (explore) has completed successfully. Use read_agent with agent_id \\\"ag-11111111\\\" to retrieve the full results.\\n</system_notification>\"}" +
        "]}"
        let run2 = run1.Replace("ag-11111111", "ag-22222222")
        let n1 = ReplayRequestNormalizer.NormalizeJson(run1)
        let n2 = ReplayRequestNormalizer.NormalizeJson(run2)
        // Tool result stabilizes to configured name, while S11-029 notification tails stay strictly literal.
        Assert.Contains("agent_id: indexer.", n1.Messages[1]!!["content"]!!.GetValue[string](), StringComparison.Ordinal)
        Assert.Contains("agent_id: indexer.", n2.Messages[1]!!["content"]!!.GetValue[string](), StringComparison.Ordinal)
        Assert.Contains("agent_id \"ag-11111111\"", n1.Messages[2]!!["content"]!!.GetValue[string](), StringComparison.Ordinal)
        Assert.Contains("agent_id \"ag-22222222\"", n2.Messages[2]!!["content"]!!.GetValue[string](), StringComparison.Ordinal)
        let diff = ReplayRequestComparer.Compare(n1, n2)
        Assert.False(diff.IsEqual)
        Assert.Contains("messages[2].content", diff.FormatReport(), StringComparison.Ordinal)
    }

    @Fact
    public func SpillPathMatchingIsLinearAndPreservesPrecedingDelimiters() {
        let prev = "{\"messages\":[{\"role\":\"tool\",\"tool_call_id\":\"c1\",\"content\":\"previous=/home/u/.galaxy/session-state/temp/123-galaxy-tool-output-abc.txt\"}]}"
        let curr = "{\"messages\":[{\"role\":\"tool\",\"tool_call_id\":\"c1\",\"content\":\"current=/home/u/.galaxy/session-state/temp/123-galaxy-tool-output-abc.txt\"}]}"
        let nPrev = ReplayRequestNormalizer.NormalizeJson(prev)
        let nCurr = ReplayRequestNormalizer.NormalizeJson(curr)
        Assert.Equal("previous=" + ReplayPlaceholders.SpillFilePath, nPrev.Messages[0]!!["content"]!!.GetValue[string]())
        Assert.Equal("current=" + ReplayPlaceholders.SpillFilePath, nCurr.Messages[0]!!["content"]!!.GetValue[string]())
        Assert.False(ReplayRequestComparer.Compare(nPrev, nCurr).IsEqual)

        // 32 KiB adversarial input without spill path must complete in linear time (milliseconds).
        let huge = String('a', 32768) + "/session-state/temp/no-match"
        let hugeReq = "{\"messages\":[{\"role\":\"tool\",\"tool_call_id\":\"c1\",\"content\":" + JsonValue.Create(huge).ToJsonString() + "}]}"
        let sw = Stopwatch.StartNew()
        let normalized = ReplayRequestNormalizer.NormalizeJson(hugeReq)
        sw.Stop()
        Assert.Equal(huge, normalized.Messages[0]!!["content"]!!.GetValue[string]())
        Assert.True(sw.ElapsedMilliseconds < 500, "Expected linear-time spill normalization; took ${sw.ElapsedMilliseconds}ms")
    }

    @Fact
    public func DuplicateJsonKeysInToolResultsAndFunctionArgumentsNeverCrash() {
        let req = "{\"messages\":[" +
            "{\"role\":\"assistant\",\"content\":\"\",\"tool_calls\":[{\"id\":\"c1\",\"type\":\"function\",\"function\":{\"name\":\"view\",\"arguments\":\"{\\\"x\\\":1,\\\"x\\\":2}\"}}]}," +
            "{\"role\":\"tool\",\"tool_call_id\":\"c1\",\"content\":\"{\\\"x\\\":1,\\\"x\\\":2}\"}" +
        "]}"
        let normalized = ReplayRequestNormalizer.NormalizeJson(req)
        let args = normalized.Messages[0]!!["tool_calls"]!![0]!!["function"]!!["arguments"]!!.GetValue[string]()
        let content = normalized.Messages[1]!!["content"]!!.GetValue[string]()
        Assert.Equal("{\"x\":2}", args)
        Assert.Equal("{\"x\":2}", content)
    }

    @Fact
    public func FixtureAndInterruptionRecognizersDoNotMaskUnrelatedToolOutput() {
        let unrelatedImage = "{\"messages\":[" +
            "{\"role\":\"assistant\",\"content\":\"\",\"tool_calls\":[{\"id\":\"c1\",\"type\":\"function\",\"function\":{\"name\":\"view\",\"arguments\":\"{}\"}}]}," +
            "{\"role\":\"tool\",\"tool_call_id\":\"c1\",\"content\":\"Notes about invalid MCP image handling in docs.\"}" +
        "]}"
        let nImage = ReplayRequestNormalizer.NormalizeJson(unrelatedImage)
        Assert.Equal("Notes about invalid MCP image handling in docs.", nImage.Messages[1]!!["content"]!!.GetValue[string]())

        let reconfigProse = "{\"messages\":[{\"role\":\"tool\",\"tool_call_id\":\"c1\",\"content\":\"The shell context was reconfigured successfully.\"}]}"
        let nProse = ReplayRequestNormalizer.NormalizeJson(reconfigProse)
        Assert.Equal("The shell context was reconfigured successfully.", nProse.Messages[0]!!["content"]!!.GetValue[string]())
    }

    @Fact
    public func ParallelMcpSkillResultsAreArrivalOrderIndependentAndHandleSuccessEnvelopes() {
        let blockA = "<skill-context source=\"mcp\" name=\"docs:alpha-1111aaaa\" server-id=\"srv-alpha\" server-name=\"docs\" uri=\"mcp://srv-alpha/alpha-1111aaaa/SKILL.md\" root-uri=\"mcp://srv-alpha/alpha-1111aaaa/\" manifest=\"aaaa1111\">\nAlpha\n</skill-context>"
        let blockB = "<skill-context source=\"mcp\" name=\"docs:beta-2222bbbb\" server-id=\"srv-beta\" server-name=\"docs\" uri=\"mcp://srv-beta/beta-2222bbbb/SKILL.md\" root-uri=\"mcp://srv-beta/beta-2222bbbb/\" manifest=\"bbbb2222\">\nBeta\n</skill-context>"
        let envA = JsonValue.Create("{\"resultType\":\"success\",\"textResultForLlm\":" + JsonValue.Create(blockA).ToJsonString() + "}").ToJsonString()
        let envB = JsonValue.Create("{\"resultType\":\"success\",\"textResultForLlm\":" + JsonValue.Create(blockB).ToJsonString() + "}").ToJsonString()

        let forwardPlain = "{\"messages\":[" +
            "{\"role\":\"assistant\",\"content\":\"\",\"tool_calls\":[" +
                "{\"id\":\"cA\",\"type\":\"function\",\"function\":{\"name\":\"skill\",\"arguments\":\"{\\\"skill\\\":\\\"a\\\"}\"}}," +
                "{\"id\":\"cB\",\"type\":\"function\",\"function\":{\"name\":\"skill\",\"arguments\":\"{\\\"skill\\\":\\\"b\\\"}\"}}" +
            "]}," +
            "{\"role\":\"tool\",\"tool_call_id\":\"cA\",\"content\":" + JsonValue.Create(blockA).ToJsonString() + "}," +
            "{\"role\":\"tool\",\"tool_call_id\":\"cB\",\"content\":" + JsonValue.Create(blockB).ToJsonString() + "}" +
        "]}"
        let reversedStart = "{\"messages\":[" +
            "{\"role\":\"assistant\",\"content\":\"\",\"tool_calls\":[" +
                "{\"id\":\"rA\",\"type\":\"function\",\"function\":{\"name\":\"skill\",\"arguments\":\"{\\\"skill\\\":\\\"a\\\"}\"}}," +
                "{\"id\":\"rB\",\"type\":\"function\",\"function\":{\"name\":\"skill\",\"arguments\":\"{\\\"skill\\\":\\\"b\\\"}\"}}" +
            "]}," +
            "{\"role\":\"tool\",\"tool_call_id\":\"rB\",\"content\":$envB},"
        let reversedEnd = "{\"role\":\"tool\",\"tool_call_id\":\"rA\",\"content\":$envA}]}"

        let nForward = ReplayRequestNormalizer.NormalizeJson(forwardPlain)
        for intervening in []string{"", "{\"role\":\"user\",\"content\":\"<reminder>transient</reminder>\"},",
            "{\"role\":\"user\",\"content\":[\" \",\"<reminder>transient</reminder>\"]},"} {
            let nReversed = ReplayRequestNormalizer.NormalizeJson(reversedStart + intervening + reversedEnd)
            let diff = ReplayRequestComparer.Compare(nForward, nReversed)
            Assert.True(diff.IsEqual, diff.FormatReport())
            Assert.Contains("server-id=\"mcp-server-0\"", nReversed.Messages[1]!!["content"]!!.GetValue[string](), StringComparison.Ordinal)
            Assert.Contains("server-id=\"mcp-server-1\"", nReversed.Messages[2]!!["content"]!!.GetValue[string](), StringComparison.Ordinal)
        }
    }

    @Fact
    public func RepeatedToolIdsKeepLegacyMcpAliasOrdering() {
        let a = "{\"id\":\"a\",\"type\":\"function\",\"function\":{\"name\":\"skill\",\"arguments\":\"{}\"}}"
        let b = a.Replace("\"a\"", "\"b\"", StringComparison.Ordinal)
        let first = JsonValue.Create(HashlessMcpBlock("first")).ToJsonString()
        let middle = JsonValue.Create(HashlessMcpBlock("middle")).ToJsonString()
        let last = JsonValue.Create(HashlessMcpBlock("last")).ToJsonString()
        let normalized = ReplayRequestNormalizer.NormalizeJson("{\"messages\":[" +
            "{\"role\":\"assistant\",\"tool_calls\":[$a,$b,$a]}," +
            "{\"role\":\"tool\",\"tool_call_id\":\"a\",\"content\":$first}," +
            "{\"role\":\"tool\",\"tool_call_id\":\"b\",\"content\":$middle}," +
            "{\"role\":\"tool\",\"tool_call_id\":\"a\",\"content\":$last}]}")
        Assert.Equal("mcp-server-0", normalized.Mappings.McpServerIds["first"])
        Assert.Equal("mcp-server-1", normalized.Mappings.McpServerIds["last"])
        Assert.Equal("mcp-server-2", normalized.Mappings.McpServerIds["middle"])
    }

    @Fact
    public func DiscardedSpillPreviewsNeverAllocateMcpAliases() {
        let retained = JsonValue.Create(HashlessMcpBlock("retained")).ToJsonString()
        let prefix = "Output too large to read at once (1 MB). Saved to: /work/session-state/temp/123-galaxy-tool-output-deadbeef.txt\n"
        let withPreview = JsonValue.Create(prefix + HashlessMcpBlock("discarded")).ToJsonString()
        let withoutPreview = JsonValue.Create(prefix + "plain preview").ToJsonString()
        for tool in []string{"bash", "read_powershell", "large_output"} {
            let start = "{\"messages\":[{\"role\":\"assistant\",\"tool_calls\":["
                + "{\"id\":\"spill\",\"type\":\"function\",\"function\":{\"name\":\"$tool\",\"arguments\":\"{}\"}},"
                + "{\"id\":\"skill\",\"type\":\"function\",\"function\":{\"name\":\"skill\",\"arguments\":\"{}\"}}]},"
                + "{\"role\":\"tool\",\"tool_call_id\":\"skill\",\"content\":$retained},"
                + "{\"role\":\"tool\",\"tool_call_id\":\"spill\",\"content\":[{\"type\":\"text\",\"text\":"
            let end = "}]}]}"
            let first = ReplayRequestNormalizer.NormalizeJson(start + withPreview + end)
            let second = ReplayRequestNormalizer.NormalizeJson(start + withoutPreview + end)
            Assert.True(ReplayRequestComparer.Compare(first, second).IsEqual)
            Assert.Equal("mcp-server-0", first.Mappings.McpServerIds["retained"])
            Assert.False(first.Mappings.McpServerIds.ContainsKey("discarded"))
        }
    }

    @Fact
    public func SpillLikeShellOutputKeepsDifferencesWhenTheBasenameIsNotCanonical() {
        let canonical = ReplayPlaceholders.SpillFileName
        for path in []string{"/work/report.txt", "/work/$canonical.txt", "/work/report-$canonical",
            "/work/$canonical/report.txt", "/work/report\\$canonical", "/work/session-state/temp\\123-galaxy-tool-output-a.txt"} {
            let header = "Output too large to read at once (1 MB). Saved to: $path\n"
            let first = header + "First preview"
            let second = header + "Different preview"
            let template = "{\"messages\":[{\"role\":\"tool\",\"name\":\"bash\",\"content\":CONTENT}]}"
            let expected = ReplayRequestNormalizer.NormalizeJson(template.Replace("CONTENT", JsonValue.Create(first).ToJsonString()))
            let actual = ReplayRequestNormalizer.NormalizeJson(template.Replace("CONTENT", JsonValue.Create(second).ToJsonString()))
            Assert.Equal(first, expected.Messages[0]!!["content"]!!.GetValue[string]())
            Assert.Equal(second, actual.Messages[0]!!["content"]!!.GetValue[string]())
            Assert.False(ReplayRequestComparer.Compare(expected, actual).IsEqual)
        }
    }

    @Fact
    public func ExactJsonNumericComparisonDistinguishesExtremeAndHighPrecisionValues() {
        let oneInt = ReplayRequestNormalizer.NormalizeJson("{\"messages\":[{\"role\":\"user\",\"content\":\"ok\"}],\"response_format\":{\"v\":1}}")
        let oneFloat = ReplayRequestNormalizer.NormalizeJson("{\"messages\":[{\"role\":\"user\",\"content\":\"ok\"}],\"response_format\":{\"v\":1.0}}")
        let oneSci = ReplayRequestNormalizer.NormalizeJson("{\"messages\":[{\"role\":\"user\",\"content\":\"ok\"}],\"response_format\":{\"v\":1e0}}")
        Assert.True(ReplayRequestComparer.Compare(oneInt, oneFloat).IsEqual)
        Assert.True(ReplayRequestComparer.Compare(oneInt, oneSci).IsEqual)

        let tiny = ReplayRequestNormalizer.NormalizeJson("{\"messages\":[{\"role\":\"user\",\"content\":\"ok\"}],\"response_format\":{\"v\":1e-30}}")
        let zero = ReplayRequestNormalizer.NormalizeJson("{\"messages\":[{\"role\":\"user\",\"content\":\"ok\"}],\"response_format\":{\"v\":0}}")
        Assert.False(ReplayRequestComparer.Compare(tiny, zero).IsEqual)

        let hugeA = ReplayRequestNormalizer.NormalizeJson("{\"messages\":[{\"role\":\"user\",\"content\":\"ok\"}],\"response_format\":{\"v\":1e400}}")
        let hugeB = ReplayRequestNormalizer.NormalizeJson("{\"messages\":[{\"role\":\"user\",\"content\":\"ok\"}],\"response_format\":{\"v\":1e401}}")
        Assert.False(ReplayRequestComparer.Compare(hugeA, hugeB).IsEqual)

        let bigIntA = ReplayRequestNormalizer.NormalizeJson("{\"messages\":[{\"role\":\"user\",\"content\":\"ok\"}],\"response_format\":{\"v\":123456789012345678901234567890}}")
        let bigIntB = ReplayRequestNormalizer.NormalizeJson("{\"messages\":[{\"role\":\"user\",\"content\":\"ok\"}],\"response_format\":{\"v\":123456789012345678901234567891}}")
        Assert.False(ReplayRequestComparer.Compare(bigIntA, bigIntB).IsEqual)
    }

    @Fact
    public func MultipartToolResultsTraverseEnvironmentToolResultAndExtraNormalizers() {
        let options = ReplayNormalizationOptions(
            workingDirectory: "/work/repo",
            extraToolNormalizers: []ReplayToolResultNormalizer{
                ReplayToolResultNormalizer.ForAllTools("mask-nonce", s -> s.Replace("nonce=55", "nonce=FIXED"))
            }
        )
        let req = "{\"messages\":[" +
            "{\"role\":\"assistant\",\"content\":\"\",\"tool_calls\":[{\"id\":\"c1\",\"type\":\"function\",\"function\":{\"name\":\"bash\",\"arguments\":\"{\\\"command\\\":\\\"snap\\\"}\"}}]}," +
            "{\"role\":\"tool\",\"tool_call_id\":\"c1\",\"content\":[" +
                "{\"type\":\"text\",\"text\":\"  path=/work/repo/out.png nonce=55\\n<shellId: 9 completed with exit code 0>  \"}," +
                "{\"type\":\"image_url\",\"image_url\":{\"url\":\"data:image/png;base64,AAAA\"}}" +
            "]}" +
        "]}"
        let normalized = ReplayRequestNormalizer.NormalizeJson(req, options)
        let parts = normalized.Messages[1]!!["content"]
        Assert.NotNull(parts)
        Assert.Equal("path=${ReplayPlaceholders.Workdir}/out.png nonce=FIXED\n<exited with exit code 0>", parts!![0]!!["text"]!!.GetValue[string]())
        Assert.Equal("data:image/png;base64,AAAA", parts!![1]!!["image_url"]!!["url"]!!.GetValue[string]())
    }

    @Fact
    public func PathNormalizationPreservesUnrelatedJsonFormattingInMessageText() {
        let winOpts = ReplayNormalizationOptions(workingDirectory: "C:\\work\\repo")
        let unixOpts = ReplayNormalizationOptions(workingDirectory: "/work/repo")
        let winJsonText = "{\n  \"z\": 1,\n  \"a\": \"C:\\\\work\\\\repo\\\\src\\\\Main.gs\"\n}"
        let unixJsonText = "{\n  \"z\": 1,\n  \"a\": \"/work/repo/src/Main.gs\"\n}"
        let reorderedUnixJsonText = "{\n  \"a\": \"/work/repo/src/Main.gs\",\n  \"z\": 1\n}"

        let nWin = ReplayRequestNormalizer.NormalizeJson(
            "{\"messages\":[{\"role\":\"user\",\"content\":" + JsonValue.Create(winJsonText).ToJsonString() + "}]}",
            winOpts
        )
        let nUnix = ReplayRequestNormalizer.NormalizeJson(
            "{\"messages\":[{\"role\":\"user\",\"content\":" + JsonValue.Create(unixJsonText).ToJsonString() + "}]}",
            unixOpts
        )
        let nReordered = ReplayRequestNormalizer.NormalizeJson(
            "{\"messages\":[{\"role\":\"user\",\"content\":" + JsonValue.Create(reorderedUnixJsonText).ToJsonString() + "}]}",
            unixOpts
        )

        Assert.True(ReplayRequestComparer.Compare(nUnix, nWin).IsEqual)
        Assert.Equal("{\n  \"z\": 1,\n  \"a\": \"${ReplayPlaceholders.Workdir}/src/Main.gs\"\n}", nWin.Messages[0]!!["content"]!!.GetValue[string]())
        Assert.False(ReplayRequestComparer.Compare(nUnix, nReordered).IsEqual)
    }

    @Fact
    public func WindowsPathsWithPunctuationAndFilesystemRootWorkdirsNormalizeCleanly() {
        let winPunctOpts = ReplayNormalizationOptions(workingDirectory: "C:\\work")
        let nPunct = ReplayRequestNormalizer.NormalizeJson(
            "{\"messages\":[{\"role\":\"user\",\"content\":\"Read (see C:\\\\work\\\\(docs)\\\\a.txt) and C:\\\\work\\\\[v2]\\\\b+1@2.txt.\"}]}",
            winPunctOpts
        )
        Assert.Equal(
            "Read (see ${ReplayPlaceholders.Workdir}/(docs)/a.txt) and ${ReplayPlaceholders.Workdir}/[v2]/b+1@2.txt.",
            nPunct.Messages[0]!!["content"]!!.GetValue[string]()
        )

        let unixRootOpts = ReplayNormalizationOptions(workingDirectory: "/")
        let nUnixRoot = ReplayRequestNormalizer.NormalizeJson(
            "{\"messages\":[{\"role\":\"user\",\"content\":\"Open /src/app.gs and visit https://example.com/x\"},{\"role\":\"assistant\",\"content\":\"\",\"tool_calls\":[{\"id\":\"c1\",\"type\":\"function\",\"function\":{\"name\":\"view\",\"arguments\":\"{\\\"cwd\\\":\\\"/\\\",\\\"path\\\":\\\"/src/app.gs\\\"}\"}}]}]}",
            unixRootOpts
        )
        Assert.Equal("Open ${ReplayPlaceholders.Workdir}/src/app.gs and visit https://example.com/x", nUnixRoot.Messages[0]!!["content"]!!.GetValue[string]())
        Assert.Equal("{\"cwd\":\"${ReplayPlaceholders.Workdir}\",\"path\":\"${ReplayPlaceholders.Workdir}/src/app.gs\"}", nUnixRoot.Messages[1]!!["tool_calls"]!![0]!!["function"]!!["arguments"]!!.GetValue[string]())

        let winRootOpts = ReplayNormalizationOptions(workingDirectory: "C:\\")
        let winRootArgs = JsonValue.Create("{\"cwd\":\"C:\\\\\",\"path\":\"C:\\\\src\\\\app.gs\"}").ToJsonString()
        let nWinRoot = ReplayRequestNormalizer.NormalizeJson(
            "{\"messages\":[{\"role\":\"user\",\"content\":\"Open C:\\\\src\\\\app.gs and c:\\\\(docs)\\\\a.txt\"},{\"role\":\"assistant\",\"content\":\"\",\"tool_calls\":[{\"id\":\"c1\",\"type\":\"function\",\"function\":{\"name\":\"view\",\"arguments\":$winRootArgs}}]}]}",
            winRootOpts
        )
        Assert.Equal("Open ${ReplayPlaceholders.Workdir}/src/app.gs and ${ReplayPlaceholders.Workdir}/(docs)/a.txt", nWinRoot.Messages[0]!!["content"]!!.GetValue[string]())
        Assert.Equal("{\"cwd\":\"${ReplayPlaceholders.Workdir}\",\"path\":\"${ReplayPlaceholders.Workdir}/src/app.gs\"}", nWinRoot.Messages[1]!!["tool_calls"]!![0]!!["function"]!!["arguments"]!!.GetValue[string]())
    }

    @Fact
    public func SystemMessagesIgnoreOptionalNameAndExtraFields() {
        let sysA = ReplayRequestNormalizer.NormalizeJson(
            "{\"messages\":[{\"role\":\"system\",\"name\":\"A\",\"content\":\"Prompt A\"},{\"role\":\"user\",\"content\":\"hi\"}]}"
        )
        let sysB = ReplayRequestNormalizer.NormalizeJson(
            "{\"messages\":[{\"role\":\"system\",\"name\":\"B\",\"content\":\"Prompt B\",\"extra\":123},{\"role\":\"user\",\"content\":\"hi\"}]}"
        )
        let diff = ReplayRequestComparer.Compare(sysA, sysB)
        Assert.True(diff.IsEqual, diff.FormatReport())
        Assert.Equal("{\"messages\":[{\"role\":\"system\",\"content\":\"${ReplayPlaceholders.System}\"},{\"role\":\"user\",\"content\":\"hi\"}]}", sysA.ToJson())
    }
}
